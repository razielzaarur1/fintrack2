/**
 * Local demo server: in-memory Postgres (PGlite) + seed + realistic sample data, API on :4000.
 * Prints a device token for the browser. Never touches production or real bank data.
 *   node scripts/dev-server.ts
 */
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap } from '@fintrack/db';
import { FieldCipher, generateCredentialKeys, parseDataKey } from '@fintrack/crypto';
import { afterDataChange, createPairingCode, ingestLogin, loadCatalogs, pairDevice, patchSettings, setSecret, silentLogger, type ScrapedTxn } from '@fintrack/app';
import { buildServer } from '../apps/api/src/server.ts';
import { buildTmaServer } from '../apps/api/src/tma.ts';

const db = await createTestDb();
const userId = await db.tx((q) => bootstrap(q));
const ctx = { db, cipher: new FieldCipher(parseDataKey('9'.repeat(64))), userId, log: silentLogger, now: () => new Date() };
await setSecret(ctx, 'setup_completed', 'demo');
await patchSettings(ctx, { general: { monthStartDay: 10 }, recurring: { requireApproval: false }, notifications: { quietHours: { enabled: false } } }, 'system');

const login = async (code: string, name: string) => (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,$2,$3,'demo') RETURNING id`, [userId, code, name])).rows[0]!.id;
const bankLogin = await login('otsarHahayal', 'עו"ש אוצר החייל');
const cardLogin = await login('max', 'מקס');
const iso = (d: string) => new Date(`${d}T00:00:00+02:00`).toISOString();
const today = new Date();
const nextYm = (back: number) => ym(back - 1);
const ym = (back: number) => { const d = new Date(today.getFullYear(), today.getMonth() - back, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const bank: ScrapedTxn[] = [];
const card: ScrapedTxn[] = [];
for (let b = 4; b >= 0; b--) {
  const m = ym(b);
  bank.push({ date: iso(`${m}-06`), chargedAmount: 12800, description: 'משכורת אקמה בע"מ', status: 'completed' });
  bank.push({ date: iso(`${m}-14`), chargedAmount: -1900, description: 'הראל פנסיה וגמל', status: 'completed' });
  bank.push({ date: iso(`${m}-01`), chargedAmount: -4200, description: 'העברה לבעל הבית', status: 'completed' });
  bank.push({ date: iso(`${m}-19`), chargedAmount: 173, description: 'ביטוח לאומי קצבת ילדים', status: 'completed' });
  card.push({ date: iso(`${m}-03`), processedDate: iso(`${nextYm(b)}-10`), chargedAmount: -54.9, description: 'NETFLIX.COM', status: 'completed' });
  card.push({ date: iso(`${m}-08`), processedDate: iso(`${nextYm(b)}-10`), chargedAmount: -612, description: 'שופרסל דיל 123', status: 'completed', category: 'מזון' });
  card.push({ date: iso(`${m}-12`), processedDate: iso(`${nextYm(b)}-10`), chargedAmount: -180, description: 'WOLT', status: 'completed' });
  card.push({ date: iso(`${m}-16`), processedDate: iso(`${nextYm(b)}-10`), chargedAmount: -95, description: 'ארומה תל אביב', status: 'completed', category: 'מסעדות' });
  card.push({ date: iso(`${m}-21`), processedDate: iso(`${nextYm(b)}-10`), chargedAmount: -340, description: 'פז yellow', status: 'completed', category: 'דלק' });
  card.push({ date: iso(`${m}-23`), processedDate: iso(`${nextYm(b)}-10`), chargedAmount: -260, description: 'SHEIN', status: 'completed' });
}
card.push({ date: iso(`${ym(1)}-05`), processedDate: iso(`${ym(0)}-10`), chargedAmount: -350, originalAmount: -100, originalCurrency: 'USD', description: 'HOTEL ATHENS', status: 'completed' });
card.push({ date: iso(`${ym(0)}-02`), processedDate: iso(`${ym(0)}-10`), chargedAmount: -450, description: 'KSP', status: 'completed', installments: { number: 2, total: 6 } });
card.push({ date: iso(`${ym(0)}-04`), processedDate: iso(`${ym(0)}-10`), chargedAmount: -133, description: 'מסעדה לא מוכרת', status: 'pending' });
const lex = (await loadCatalogs(db, userId)).lexicon;
const a = await ingestLogin(ctx, bankLogin, [{ accountNumber: '123-456', balance: 3200, txns: bank }], lex);
const c = await ingestLogin(ctx, cardLogin, [{ accountNumber: '4321', txns: card }], lex);
await afterDataChange(ctx, [...a.changedTxnIds, ...c.changedTxnIds]);

const { code } = await createPairingCode(ctx, 'cli');
const { token } = await pairDevice(ctx, code, 'demo', 'dev');
const api = await buildServer({ ctx, readonly: db, credsPublicPem: generateCredentialKeys().publicPem, serviceToken: 'dev-service-token', uploadsDir: '/tmp/ft2-dev-uploads', secureCookies: false, sendTelegram: async (t) => { process.stdout.write(`[telegram] ${t}\n`); return true; } });
await api.listen({ port: Number(process.env.PORT ?? 4000), host: '127.0.0.1' });
process.stdout.write(`DEVICE_TOKEN=${token}\n`);

// Pairing code for another browser (e.g. a phone on the LAN): codes live 15 minutes, so a fresh one is
// written every 10 minutes to DEMO_PAIR_FILE (demo data only – never production).
const pairFile = process.env.DEMO_PAIR_FILE;
if (pairFile) {
  const fs = await import('node:fs');
  const fresh = async () => { const c = await createPairingCode(ctx, 'cli'); fs.writeFileSync(pairFile, `${c.code}\n`, { mode: 0o600 }); };
  await fresh();
  setInterval(() => void fresh(), 10 * 60_000).unref?.();
  setInterval(() => {}, 1 << 30); // keep the process alive
}

// Mini App on :4100 with a demo bot token + owner id 42 (initData can be signed locally for testing).
const DEMO_BOT = '000000:demo-bot-token-for-local-testing-only';
await setSecret(ctx, 'telegram_bot_token', DEMO_BOT);
await db.query(`INSERT INTO telegram_identity(user_id, telegram_user_id, chat_id) VALUES ($1,'42','42') ON CONFLICT DO NOTHING`, [userId]);
const tma = await buildTmaServer({ ctx, readonly: db, credsPublicPem: generateCredentialKeys().publicPem, serviceToken: 'dev-service-token', uploadsDir: '/tmp/ft2-dev-uploads', secureCookies: false, sendTelegram: async () => true }, process.env.TMA_STATIC ?? null);
await tma.listen({ port: Number(process.env.TMA_PORT ?? 4100), host: '127.0.0.1' });
process.stdout.write(`TMA_DEMO_BOT=${DEMO_BOT}\n`);
