/** The API's side of the link reader: a separate service that opens the page. The API never opens a link itself. */
import { UserError, type LinkContent, type LinkReader } from '@fintrack/app';

const REASONS: Record<string, string> = {
  unreachable: 'לא הצלחתי לפתוח את הכתובת (ייתכן שפג תוקף הקישור)',
  timeout: 'הדף לא נטען בזמן',
  empty: 'לא נמצא בדף טקסט לקריאה',
  too_big: 'הקובץ גדול מדי',
  busy: 'יש כרגע יותר מדי קישורים בתור, נסה שוב בעוד דקה',
  failed: 'פתיחת הדף נכשלה',
};
/** The reader's answer comes from a process that reads untrusted pages: it is capped and checked. */
const MAX_REPLY = 25 * 1024 * 1024;

export function httpLinkReader(base: string, fetchImpl: typeof fetch = fetch): LinkReader {
  return async (url): Promise<LinkContent> => {
    let res: Response;
    let body: { text?: unknown; pdfBase64?: unknown; fileBase64?: unknown; error?: unknown };
    try {
      res = await fetchImpl(`${base}/render`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }), signal: AbortSignal.timeout(150_000) });
      if (Number(res.headers.get('content-length') ?? 0) > MAX_REPLY) throw new Error('reply too large');
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > MAX_REPLY) throw new Error('reply too large');
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof body;
    } catch {
      throw new UserError('link_reader_down', 'שירות פתיחת הקישורים לא זמין כרגע');
    }
    if (res.ok && typeof body.fileBase64 === 'string') return { file: Buffer.from(body.fileBase64, 'base64') };
    if (res.ok && typeof body.pdfBase64 === 'string' && typeof body.text === 'string') return { text: body.text.slice(0, 20_000), pdf: Buffer.from(body.pdfBase64, 'base64') };
    throw new UserError('link_failed', REASONS[String(body.error)] ?? REASONS.failed!);
  };
}
