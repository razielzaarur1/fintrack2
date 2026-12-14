import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { DriverInput, ScraperDriver } from '@fintrack/app';
import { createRemoteDriver } from '../src/remote-driver.ts';
import { sandboxServer } from '../src/sandbox.ts';

const LOGIN = '11111111-2222-4333-8444-555555555555';

async function withSandbox(inner: ScraperDriver, fn: (port: number, seen: DriverInput[]) => Promise<void>) {
  const seen: DriverInput[] = [];
  const server = sandboxServer({ run: (i) => { seen.push(i); return inner.run(i); } }, { profileRoot: '/profiles' });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try { await fn((server.address() as AddressInfo).port, seen); } finally { server.close(); }
}

const base = (o: Partial<DriverInput> = {}): DriverInput => ({
  loginId: LOGIN, institution: 'max', credentials: { username: 'u', password: 'p' }, startDate: '2026-01-01', profileDir: '/ignored',
  longTermToken: null, otpCode: async () => null, timeoutMs: 60_000, ...o,
});

test('a scrape runs in the sandbox: details go in, OTP and progress come back, the result returns', async () => {
  await withSandbox({
    run: async (i) => {
      i.progress?.('login');
      const code = await i.otpCode();
      return { ok: true, accounts: [{ accountNumber: '1234', balance: 5, txns: [] }], longTermToken: `${i.credentials.username}:${code}` };
    },
  }, async (port, seen) => {
    const steps: string[] = [];
    const r = await createRemoteDriver({ host: '127.0.0.1', port }).run(base({ otpCode: async () => '777', progress: (s) => steps.push(s) }));
    assert.deepEqual(r, { ok: true, accounts: [{ accountNumber: '1234', balance: 5, txns: [] }], longTermToken: 'u:777' });
    assert.deepEqual(steps, ['login']);
    // The sandbox names the profile itself, under its own folder, by the login id.
    assert.equal(seen[0]!.profileDir, `/profiles/${LOGIN}`);
  });
});

test('the live view works through the sandbox: pictures, clicks and "moved"', async () => {
  let clicked: number[] = [];
  let moved = false;
  await withSandbox({
    run: async (i) => {
      const outcome = await i.handoff!('captcha', {
        size: { width: 10, height: 20 },
        snapshot: async () => (moved ? null : Buffer.from('pic')),
        click: async (x, y) => { clicked = [x, y]; moved = true; },
        moved: () => moved,
      });
      return { ok: false, errorClass: 'bot_blocked', message: outcome };
    },
  }, async (port) => {
    const r = await createRemoteDriver({ host: '127.0.0.1', port }).run(base({
      handoff: async (kind, view) => {
        assert.equal(kind, 'captcha');
        assert.deepEqual(view.size, { width: 10, height: 20 });
        assert.equal((await view.snapshot())!.toString(), 'pic');
        assert.equal(view.moved(), false);
        await view.click(0.5, 0.25);
        assert.equal(view.moved(), true);
        assert.equal(await view.snapshot(), null);
        return 'moved';
      },
    }));
    assert.deepEqual(clicked, [0.5, 0.25]);
    assert.deepEqual(r, { ok: false, errorClass: 'bot_blocked', message: 'moved' });
  });
});

test('a failure inside the sandbox, or a bad login id, comes back as a failed scrape', async () => {
  await withSandbox({ run: async () => { throw new Error('boom'); } }, async (port) => {
    const r = await createRemoteDriver({ host: '127.0.0.1', port }).run(base());
    assert.equal(r.ok, false);
    assert.match((r as { message: string }).message, /boom/);
    const bad = await createRemoteDriver({ host: '127.0.0.1', port }).run(base({ loginId: '../etc' }));
    assert.match((bad as { message: string }).message, /bad login id/);
  });
});

test('no sandbox: a clear failure, not a hang', async () => {
  await withSandbox({ run: async () => ({ ok: true, accounts: [] }) }, async () => {});
  await assert.rejects(createRemoteDriver({ host: '127.0.0.1', port: 1 }).run(base()));
});
