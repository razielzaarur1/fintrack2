/**
 * The worker's side of the scraper sandbox. The worker keeps the database and the keys and opens the bank login;
 * the browser runs in the sandbox, which gets one login's details for one scrape and nothing else.
 * OTP codes, progress and the live view pass back over the same connection.
 */
import net from 'node:net';
import type { DriverInput, DriverResult, HandoffView, ScraperDriver } from '@fintrack/app';
import { peer } from './rpc.ts';

export function createRemoteDriver(opts: { host: string; port: number; connect?: (o: { host: string; port: number }) => net.Socket }): ScraperDriver {
  const connect = opts.connect ?? ((o) => net.connect(o));
  return {
    async run(input: DriverInput): Promise<DriverResult> {
      const socket = connect({ host: opts.host, port: opts.port });
      await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
      const views = new Map<number, { moved: boolean }>();
      let nextView = 1;
      const p = peer(socket, {
        progress: (m) => { input.progress?.(m.step as Parameters<NonNullable<DriverInput['progress']>>[0]); },
        otp: async () => input.otpCode(),
        handoff: async (m) => {
          if (!input.handoff) return 'cancelled';
          const viewId = nextView++;
          const state = { moved: false };
          views.set(viewId, state);
          const view: HandoffView = {
            size: m.size as HandoffView['size'],
            snapshot: async () => {
              const r = await p.request<{ data: string | null; moved: boolean }>('view.snapshot', { view: m.view });
              state.moved = r.moved;
              return r.data ? Buffer.from(r.data, 'base64') : null;
            },
            click: async (x, y) => { state.moved = (await p.request<{ moved: boolean }>('view.click', { view: m.view, x, y })).moved; },
            moved: () => state.moved,
          };
          try { return await input.handoff(m.kind as Parameters<NonNullable<DriverInput['handoff']>>[0], view); } finally { views.delete(viewId); }
        },
      });
      // Bounded even if the sandbox stops answering: the scrape's own limit, twice, and the live views on top.
      const guard = setTimeout(() => socket.destroy(), input.timeoutMs * 2 + 35 * 60_000);
      try {
        return await p.request<DriverResult>('run', {
          input: { loginId: input.loginId, institution: input.institution, credentials: input.credentials, startDate: input.startDate,
            longTermToken: input.longTermToken, timeoutMs: input.timeoutMs, handoff: !!input.handoff },
        });
      } catch (e) {
        return { ok: false, errorClass: 'error', message: `ארגז החול של הסריקה לא ענה: ${(e as Error).message}` };
      } finally {
        clearTimeout(guard);
        socket.end();
      }
    },
  };
}
