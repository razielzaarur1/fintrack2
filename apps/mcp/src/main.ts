/**
 * MCP server for Claude (plan §16). Holds NO database connection and NO secrets: the client's
 * Bearer token (ftmcp_…) is forwarded to the API gateway, which authorizes, enforces the
 * permission groups and writes the audit log for every call (reads included).
 * Transport: Streamable HTTP, stateless, at POST /mcp – reachable only through the Tailscale nginx.
 */
import http from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export function createMcpHttpServer(API: string): http.Server {

async function gateway<T>(token: string, path: string, body?: unknown): Promise<{ status: number; json: T }> {
  const res = await fetch(`${API}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as T };
}

function buildServer(token: string, sessionId: string): Server {
  const server = new Server({ name: 'fintrack', version: '2.0.0' }, {
    capabilities: { tools: {} },
    instructions: 'FinTrack – הנתונים הפיננסיים של המשתמש: תנועות, סיווגים והסבר שלהם, קישורים, סטטיסטיקות (שפת FinQL), תחזית תזרים, חיובים קבועים, ממצאים. אין גישה לפרטי התחברות לבנקים. כל פעולה – כולל קריאה – נרשמת ביומן שהמשתמש רואה. סכומים בשקלים; הוצאה שלילית. לחישובים השתמש ב-run_finql (עם verify=true כשחשוב לדייק).',
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const r = await gateway<{ name: string; description: string; inputSchema: Record<string, unknown>; write: boolean }[] | { error: string }>(token, '/api/mcp/tools');
    if (r.status !== 200 || !Array.isArray(r.json)) return { tools: [] };
    return {
      tools: r.json.map((t) => ({
        name: t.name, description: t.description, inputSchema: { type: 'object', ...t.inputSchema } as { type: 'object'; [k: string]: unknown },
        annotations: { readOnlyHint: !t.write, destructiveHint: false, openWorldHint: false },
      })),
    };
  });
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const r = await gateway<{ result?: unknown; error?: string; message?: string }>(token, '/api/mcp/call', { tool: req.params.name, args: req.params.arguments ?? {}, sessionId });
    if (r.status !== 200) return { isError: true, content: [{ type: 'text', text: r.json.message ?? r.json.error ?? `שגיאה ${r.status}` }] };
    return { content: [{ type: 'text', text: JSON.stringify(r.json.result, null, 1).slice(0, 900_000) }] };
  });
  return server;
}

const httpServer = http.createServer(async (req, res) => {
  if (req.url === '/health') { res.writeHead(200).end('ok'); return; }
  if (!req.url?.startsWith('/mcp')) { res.writeHead(404).end(); return; }
  const auth = req.headers.authorization ?? '';
  const token = auth.replace(/^Bearer\s+/i, '');
  if (!token.startsWith('ftmcp_')) { res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'missing token' })); return; }
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > 2_000_000) { res.writeHead(413).end(); return; } chunks.push(c as Buffer); }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { res.writeHead(400).end(); return; }
  const sessionId = String(req.headers['mcp-session-id'] ?? `s-${Date.now().toString(36)}`);
  const server = buildServer(token, sessionId);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { void transport.close(); void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
});

return httpServer;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const PORT = Number(process.env.MCP_PORT ?? 4200);
  createMcpHttpServer(process.env.API_URL ?? 'http://api:4000').listen(PORT, '0.0.0.0', () => process.stdout.write(`mcp listening on ${PORT}\n`));
}
