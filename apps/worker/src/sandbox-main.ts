/**
 * The scraper sandbox: Chromium and the bank scraper library, with no database, no keys and no volume but the browser
 * profiles. The worker hands it one login's details for one scrape, and gets the transactions back. Its only way out
 * is the bank-only proxy; the worker reaches it on a network of their own. Chromium runs with its own sandbox on.
 */
import { createBankDriver } from './driver.ts';
import { sandboxServer } from './sandbox.ts';

const PORT = Number(process.env.SCRAPER_PORT ?? 4500);
const log = (msg: string, extra: Record<string, unknown> = {}) => process.stdout.write(JSON.stringify({ level: 'info', svc: 'scraper', msg, ...extra }) + '\n');
const driver = createBankDriver({ chromiumPath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', proxy: process.env.SCRAPER_PROXY ?? null });
const server = sandboxServer(driver, { profileRoot: process.env.PROFILE_DIR ?? '/data/profiles', log });

server.listen(PORT, '0.0.0.0', () => log('scraper sandbox listening', { port: PORT }));

// At start, an empty page in Chromium with its sandbox on: a failure shows in this log at once, not at the next scrape.
void (async () => {
  const puppeteer = (await import('puppeteer-core')).default;
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true, timeout: 60_000, userDataDir: '/tmp/chromium-selfcheck',
    args: [...(process.env.CHROMIUM_NO_SANDBOX === '1' ? ['--no-sandbox'] : []), '--disable-dev-shm-usage', '--disable-gpu'],
    env: { ...process.env, XDG_CONFIG_HOME: '/tmp/chromium-xdg', XDG_CACHE_HOME: '/tmp/chromium-xdg' },
  });
  try {
    const page = await browser.newPage();
    await page.goto('about:blank');
    log('chromium self-check ok', { sandbox: process.env.CHROMIUM_NO_SANDBOX !== '1' });
  } finally {
    await browser.close();
  }
})().catch((e: Error) => process.stdout.write(JSON.stringify({ level: 'error', svc: 'scraper', msg: 'chromium self-check failed', err: e.message.split('\n')[0]!.slice(0, 300) }) + '\n'));
process.on('SIGTERM', () => { server.close(); process.exit(0); });
