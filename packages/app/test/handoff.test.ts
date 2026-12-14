import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import { handoffClick, handoffFinish, handoffState, patchSettings, renderNotice, runHandoff, silentLogger, waitingHandoffs, type AppContext, type HandoffView, type Notice } from '../src/index.ts';

let db: Db;
let ctx: AppContext;
let loginId: string;
before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('e'.repeat(64))), userId, log: silentLogger, now: () => new Date() };
  await patchSettings(ctx, { notifications: { quietHours: { enabled: false } } }, 'system');
  loginId = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','מקס','x') RETURNING id`, [userId])).rows[0]!.id;
});
after(async () => { await db.close(); });

function view(moveAfterClicks = 1) {
  const clicks: [number, number][] = [];
  const v: HandoffView = {
    size: { width: 412, height: 780 },
    snapshot: async () => (clicks.length >= moveAfterClicks ? null : Buffer.from('jpg')),
    click: async (x, y) => { clicks.push([x, y]); },
    moved: () => clicks.length >= moveAfterClicks,
  };
  return { v, clicks };
}

test('the owner sees the picture, clicks reach the page, and when it moves on the picture is gone', async () => {
  const { v, clicks } = view();
  let id = '';
  const run = runHandoff(ctx, { loginId, kind: 'captcha', view: v, sleep: async () => {
    if (!id) {
      id = (await waitingHandoffs(ctx))[0]!.id;
      const s = await handoffState(ctx, id);
      assert.equal(Buffer.from(s.frame!, 'base64').toString(), 'jpg');
      const n = (await db.query<{ payload: Notice }>(`SELECT payload FROM notifications_outbox WHERE type='scrape_handoff'`)).rows[0]!.payload;
      const m = await renderNotice(ctx, 'scrape_handoff', n);
      assert.ok('lines' in m && m.lines.some((l) => l.includes('רובוט')));
      await handoffClick(ctx, id, 0.25, 0.75);
    }
  } });
  assert.equal(await run, 'moved');
  assert.deepEqual(clicks, [[0.25, 0.75]]);
  const s = await handoffState(ctx, id);
  assert.equal(s.status, 'moved');
  assert.equal(s.frame, null);
  assert.equal((await db.query(`SELECT 1 FROM scrape_handoffs WHERE frame_enc IS NOT NULL`)).rowCount, 0);
  await assert.rejects(handoffClick(ctx, id, 0.5, 0.5), /נסגר/);
  const n = (await db.query<{ payload: Notice }>(`SELECT payload FROM notifications_outbox WHERE type='scrape_handoff'`)).rows[0]!.payload;
  assert.ok('skip' in await renderNotice(ctx, 'scrape_handoff', n), 'a message that waited past the end is not sent');
});

test('"done" from the owner ends the view', async () => {
  const { v } = view(99);
  const outcome = await runHandoff(ctx, { loginId, kind: 'screen', view: v, sleep: async () => {
    const w = await waitingHandoffs(ctx);
    if (w[0]) await handoffFinish(ctx, w[0].id, 'done');
  } });
  assert.equal(outcome, 'done');
});

test('a page that may not be shown ends the view without a picture', async () => {
  const v: HandoffView = { size: { width: 1, height: 1 }, snapshot: async () => null, click: async () => {}, moved: () => false };
  assert.equal(await runHandoff(ctx, { loginId, kind: 'captcha', view: v, sleep: async () => {} }), 'unsafe');
});
