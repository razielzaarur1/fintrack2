/**
 * The live view the owner uses to pass a screen the scraper cannot pass by itself (a CAPTCHA, a popup on the
 * login page). It is a fresh page at the login address, so nothing has been typed into it.
 *
 * What it guarantees:
 *  - only clicks reach the page: no keyboard, no address bar, no back or forward;
 *  - the moment the page moves anywhere (the check passed, a link, back, a redirect) the view is over and no
 *    further picture is taken;
 *  - a CAPTCHA view shows a picture only while the page still is the CAPTCHA page;
 *  - every picture has digits, e-mail addresses and fields covered, and when covering fails there is no picture;
 *  - popups, new tabs, downloads and dialogs are refused.
 */
import type { HandoffKind, HandoffView } from '@fintrack/app';
import { coveredShot, describeScreen, isBotBlock } from './screen.ts';

/** Phone width and tall: only clicks are possible, so the whole page has to be in the picture (the owner scrolls the picture). */
export const VIEW_SIZE = { width: 412, height: 1600 };

const SNAPSHOT_TRIES = 8;

// Only the parts of Puppeteer used here.
interface ViewFrame { evaluate: (fn: string) => Promise<unknown>; url: () => string; detached?: boolean }
export interface ViewPage {
  url: () => string;
  title: () => Promise<string>;
  frames: () => ViewFrame[];
  mainFrame: () => ViewFrame;
  screenshot: (o: Record<string, unknown>) => Promise<Uint8Array>;
  setViewport: (v: { width: number; height: number }) => Promise<void>;
  goto: (url: string, o: Record<string, unknown>) => Promise<unknown>;
  mouse: { click: (x: number, y: number) => Promise<void> };
  on: (event: string, handler: (x: never) => void) => unknown;
  setRequestInterception?: (on: boolean) => Promise<void>;
}

export async function openLiveView(page: ViewPage, url: string, kind: HandoffKind, settleMs = 30_000, retryMs = 1000): Promise<HandoffView> {
  let moved = false;
  let navigations = 0;
  const main = page.mainFrame();
  await page.setViewport(VIEW_SIZE);
  page.on('framenavigated', ((f: ViewFrame) => { if (f === main) navigations++; }) as (x: never) => void);
  page.on('popup', ((p: { close: () => Promise<void> }) => { void p.close().catch(() => {}); }) as (x: never) => void);
  page.on('dialog', ((d: { dismiss: () => Promise<void> }) => { void d.dismiss().catch(() => {}); }) as (x: never) => void);
  // A page that is slow to finish loading can still be shown.
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch((e: Error) => { if (!/timeout/i.test(e.message)) throw e; });
  // The CAPTCHA page draws itself, and may move once, after it "loaded": wait for it before judging the page.
  let passed = kind === 'captcha';
  for (const end = Date.now() + settleMs; passed; await new Promise((r) => setTimeout(r, 1000))) {
    if (isBotBlock(await describeScreen(page).catch(() => ''))) passed = false;
    else if (Date.now() >= end) break;
  }
  moved = passed; // no CAPTCHA this time: nothing to pass, the scrape just runs again
  const start = navigations;
  const address = (u: string) => { try { const x = new URL(u); return `${x.host}${x.pathname}`; } catch { return u; } };
  const startAddress = address(page.url());
  const changed = () => moved || navigations !== start || address(page.url()) !== startAddress;

  /** Is the page still the one that may be shown? */
  const safe = async (): Promise<boolean> => {
    if (changed()) { moved = true; return false; }
    if (kind === 'captcha') return isBotBlock(await describeScreen(page).catch(() => ''));
    return true;
  };

  return {
    size: VIEW_SIZE,
    moved: () => changed() && (moved = true),
    async snapshot() {
      // The CAPTCHA loads its frames after its text, and again at every click. A frame that is loading cannot be
      // covered, so there is no picture at that moment: try again instead of ending the view.
      for (let left = SNAPSHOT_TRIES; left > 0; left--) {
        if (await safe()) {
          const picture = await coveredShot(page, false);
          // Taken while the page was moving: thrown away.
          if (picture && (await safe())) return picture;
        }
        if (changed()) { moved = true; return null; }
        if (left > 1) await new Promise((r) => setTimeout(r, retryMs));
      }
      return null;
    },
    async click(x, y) {
      if (changed()) { moved = true; return; }
      if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return;
      await page.mouse.click(Math.round(x * VIEW_SIZE.width), Math.round(y * VIEW_SIZE.height)).catch(() => {});
    },
  };
}
