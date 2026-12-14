import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import type { FastifyInstance } from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { FieldCipher, generateCredentialKeys, parseDataKey } from '@fintrack/crypto';
import { createMcpToken, ingestLogin, loadCatalogs, patchSettings, processTransactions, rebuildLedger, setSecret, silentLogger, type AppContext } from '@fintrack/app';
import { buildServer } from '../../api/src/server.ts';
import { createMcpHttpServer } from '../src/main.ts';

let db: Db;
let ctx: AppContext;
let api: FastifyInstance;
let mcp: http.Server;
let token: string;

before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('2'.repeat(64))), userId, log: silentLogger, now: () => new Date() };
  await setSecret(ctx, 'setup_completed', 'yes');
  api = await buildServer({ ctx, readonly: db, credsPublicPem: generateCredentialKeys().publicPem, serviceToken: null, uploadsDir: '/tmp/ft2-mcp', secureCookies: false, sendTelegram: async () => false });
  await api.listen({ port: 0, host: '127.0.0.1' });
  const apiUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  mcp = createMcpHttpServer(apiUrl);
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', () => r()));
  token = (await createMcpToken(ctx, 'test', null)).token;
  await patchSettings(ctx, { mcp: { enabled: true } }, 'web');
  const login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','c','x') RETURNING id`, [userId])).rows[0]!.id;
  const r = await ingestLogin(ctx, login, [{ accountNumber: '1', txns: [{ date: '2026-11-05', chargedAmount: -42, description: 'WOLT', status: 'completed' }] }], (await loadCatalogs(db, userId)).lexicon);
  await processTransactions(ctx, r.changedTxnIds);
  await rebuildLedger(ctx);
});
after(async () => { mcp.close(); await api.close(); await db.close(); });

test('Claude-style MCP client lists tools and reads data; writes blocked in read-only; everything audited', async () => {
  const url = new URL(`http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`);
  const client = new Client({ name: 'test-claude', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const tools = await client.listTools();
  const names = tools.tools.map((t) => t.name);
  assert.ok(names.includes('search_transactions'));
  assert.ok(names.includes('run_finql'));
  assert.ok(!names.includes('set_category'), 'write tools hidden in read-only mode');
  assert.ok(!names.some((n) => /login|credential|otp/.test(n)), 'no credential tools at all');
  const r = await client.callTool({ name: 'search_transactions', arguments: { q: 'wolt' } });
  const data = JSON.parse((r.content as { text: string }[])[0]!.text) as { total: number; items: { merchant: string }[] };
  assert.equal(data.total, 1);
  assert.equal(data.items[0]!.merchant, 'WOLT');
  const f = await client.callTool({ name: 'run_finql', arguments: { source: 'metric "x" where bucket = expense value sum(spend) period all', verify: true } });
  assert.match((f.content as { text: string }[])[0]!.text, /"verified": true/);
  const w = await client.callTool({ name: 'set_category', arguments: { id: '00000000-0000-0000-0000-000000000000', categoryId: '00000000-0000-0000-0000-000000000000' } });
  assert.equal(w.isError, true);
  await client.close();
  const log = (await db.query<{ tool: string; status: string }>('SELECT tool, status FROM mcp_audit_log ORDER BY id')).rows;
  assert.deepEqual(log.map((l) => `${l.tool}:${l.status}`), ['search_transactions:ok', 'run_finql:ok', 'set_category:forbidden']);
});

test('no token → rejected before reaching the gateway', async () => {
  const port = (mcp.address() as AddressInfo).port;
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 401);
});
