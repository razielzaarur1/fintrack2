/**
 * Watchdog (plan §14.2 layer 4): streams Docker events through a socket proxy that allows ONLY
 * the events endpoint, and reports any `docker exec`, `docker cp` or unexpected container
 * (re)creation on FinTrack containers. The API logs it and alerts the owner in Telegram at once.
 */
import http from 'node:http';
import { readKey } from '@fintrack/crypto';

const DOCKER = new URL(process.env.DOCKER_EVENTS_URL ?? 'http://docker-events:2375');
const API = process.env.API_URL ?? 'http://api:4000';
const PROJECT = process.env.COMPOSE_PROJECT ?? 'ft2';
// Its own secret: it opens the watchdog route only. A key tree sealed before it existed has only the shared one.
const token = (readKey('watchdog_service_token', { required: false }) ?? readKey('service_token', { required: true }))!;
const IGNORE_CMD = /pg_isready|healthcheck/;

interface Ev { Type: string; Action: string; Actor: { ID: string; Attributes: Record<string, string> }; time: number }

/** Container id → name (from container events), to name the container behind a volume mount. */
const names = new Map<string, string>();
// Compose service containers are named <project>-<service>-<n>. Anything else carrying the project label is a
// NEW container started from a FinTrack image: Docker gives those random names (cool_aryabhata, …).
const isService = (name: string) => new RegExp(`^${PROJECT}-[a-z0-9-]+-\\d+$`).test(name);

async function post(body: Record<string, unknown>): Promise<void> {
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(`${API}/api/internal/watchdog`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-service-token': token }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
  }
  process.stderr.write(`watchdog: could not report ${JSON.stringify(body).slice(0, 300)}\n`);
}

/**
 * A FinTrack data volume (<project>_*) mounted into a container that is NOT one of the system services
 * means someone started a container with the real data attached. Always reported as data access (severe).
 */
async function reportVolume(e: Ev): Promise<void> {
  const vol = e.Actor.ID;
  if (!vol.startsWith(`${PROJECT}_`)) return;
  const cid = e.Actor.Attributes.container ?? '';
  const name = names.get(cid) ?? cid.slice(0, 12);
  if (isService(name)) return; // normal (re)start of a FinTrack service
  await post({ action: `volume_mount: ${vol} → ${e.Actor.Attributes.destination ?? '?'}`, container: name, image: null, at: new Date(e.time * 1000).toISOString(), service: null, dataAccess: true });
}

async function report(e: Ev): Promise<void> {
  const name = e.Actor.Attributes.name ?? e.Actor.ID.slice(0, 12);
  const service = isService(name) ? (e.Actor.Attributes['com.docker.compose.service'] ?? name) : null;
  // Running a command in, or copying files out of, a SYSTEM service reaches the real data → severe.
  const dataAccess = !!service && /^(exec_start|archive-path|extract-to-dir|export|copy|commit)/.test(e.Action);
  await post({ action: e.Action, container: name, image: e.Actor.Attributes.image ?? null, at: new Date(e.time * 1000).toISOString(), service, dataAccess });
}

function interesting(e: Ev): boolean {
  if (e.Type !== 'container') return false;
  if (e.Actor.Attributes['com.docker.compose.project'] !== PROJECT) return false;
  if (e.Action.startsWith('exec_start')) return !IGNORE_CMD.test(e.Action);
  return ['archive-path', 'extract-to-dir', 'export', 'copy', 'attach', 'commit'].some((a) => e.Action.startsWith(a));
}

function listen(): void {
  const filters = encodeURIComponent(JSON.stringify({ type: ['container', 'volume'] }));
  const req = http.get({ host: DOCKER.hostname, port: DOCKER.port, path: `/events?filters=${filters}` }, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          const e = JSON.parse(line) as Ev;
          if (e.Type === 'container' && e.Actor.Attributes.name) { names.set(e.Actor.ID, e.Actor.Attributes.name); if (names.size > 5000) names.clear(); }
          if (e.Type === 'volume' && e.Action === 'mount') void reportVolume(e);
          else if (interesting(e)) void report(e);
        } catch { /* ignore partial */ }
      }
    });
    res.on('end', () => setTimeout(listen, 3000));
  });
  req.on('error', () => setTimeout(listen, 5000));
}

process.stdout.write('watchdog: watching docker events\n');
listen();
