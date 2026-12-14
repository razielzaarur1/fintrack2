/** The scraper sandbox's server: one scrape per connection, with OTP, progress and the live view passed back to the worker. */
import net from 'node:net';
import path from 'node:path';
import type { DriverInput, HandoffView, ScraperDriver } from '@fintrack/app';
import { peer } from './rpc.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function sandboxServer(driver: ScraperDriver, o: { profileRoot: string; log?: (msg: string, extra?: Record<string, unknown>) => void }): net.Server {
  const log = o.log ?? (() => {});
  // One scrape at a time (the profiles belong to one browser): a connection waits until the previous one has closed.
  let free: Promise<void> = Promise.resolve();
  return net.createServer((socket) => {
    const before = free;
    let release!: () => void;
    free = new Promise<void>((r) => { release = r; });
    socket.pause();
    void before.then(() => { if (socket.destroyed) release(); else serve(socket, release); });
  });

  function serve(socket: net.Socket, release: () => void): void {
    const views = new Map<number, HandoffView>();
    let nextView = 1;
    const p = peer(socket, {
      'view.snapshot': async (m) => {
        const v = views.get(Number(m.view));
        if (!v) return { data: null, moved: true };
        const pic = await v.snapshot();
        return { data: pic ? pic.toString('base64') : null, moved: v.moved() };
      },
      'view.click': async (m) => {
        const v = views.get(Number(m.view));
        if (!v) return { moved: true };
        await v.click(Number(m.x), Number(m.y));
        return { moved: v.moved() };
      },
      run: async (m) => {
        const i = m.input as Omit<DriverInput, 'otpCode' | 'progress' | 'handoff' | 'profileDir'> & { handoff: boolean };
        if (!UUID.test(String(i.loginId))) throw new Error('bad login id');
        log('scrape started', { login: i.loginId });
        const input: DriverInput = {
          ...i,
          profileDir: path.join(o.profileRoot, i.loginId),
          otpCode: () => p.request<string | null>('otp'),
          progress: (step) => p.notify('progress', { step }),
          handoff: i.handoff
            ? async (kind, view) => {
              const id = nextView++;
              views.set(id, view);
              try { return await p.request('handoff', { kind, view: id, size: view.size }); } finally { views.delete(id); }
            }
            : undefined,
        };
        const res = await driver.run(input);
        log('scrape finished', { login: i.loginId, ok: res.ok });
        return res;
      },
    });
    void p.closed.then(release);
    socket.resume();
  }
}
