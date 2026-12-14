/** Everything the API server needs, injectable for tests. */
import type { AppContext, LinkReader, PushSender } from '@fintrack/app';
import type { Queryable } from '@fintrack/db';

export interface ApiDeps {
  ctx: AppContext;
  /** read-only connection for FinQL (production: fintrack_readonly role) */
  readonly: Queryable;
  /** RSA public key – the API can seal bank credentials but never open them */
  credsPublicPem: string;
  /** the bot's secret for the internal routes (every internal route except the watchdog's) */
  serviceToken: string | null;
  /** the watchdog's own secret: it opens /api/internal/watchdog and nothing else (absent: the bot's secret) */
  watchdogToken?: string | null;
  /** the first-run wizard opens only with this value (the link the API prints at its start); absent: no check */
  setupToken?: string | null;
  /** directory for receipt files */
  uploadsDir: string;
  /** send a Telegram message to the owner (confirmation codes, pairing). Returns false if Telegram is not configured. */
  sendTelegram: (text: string) => Promise<boolean>;
  /** web push (absent: test messages go to Telegram only) */
  push?: PushSender | null;
  /** opens a receipt link in the separate link reader service (absent: links are not available) */
  readLink?: LinkReader;
  /** replaces the call to Telegram in tests */
  telegramFetch?: typeof fetch;
  /** the network shared with the link reader: requests coming from it are refused */
  linksSubnet?: string | null;
  /** cookie Secure flag (false only in tests / http dev) */
  secureCookies: boolean;
}
