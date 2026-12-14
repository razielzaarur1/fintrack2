/**
 * AI provider abstraction. Production: Gemini (@google/genai). Tests: a scripted fake.
 * The rest of the system never talks to Google directly – only through `AiProvider`.
 */
import { GoogleGenAI } from '@google/genai';

export interface AiUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface GenerateRequest {
  model: string;
  system: string;
  prompt: string;
  /** JSON Schema for structured output. Ignored when `webSearch` is on (models cannot combine them); the reply is then parsed from text. */
  schema?: Record<string, unknown>;
  webSearch?: boolean;
  image?: { mime: string; data: Buffer } | null;
  maxOutputTokens?: number;
}

export interface GenerateResult {
  text: string;
  json: unknown;
  usage: AiUsage;
  sources: { title: string; uri: string }[];
}

export interface AiProvider {
  generate(req: GenerateRequest): Promise<GenerateResult>;
  listModels(): Promise<string[]>;
}

/** Approximate USD prices per 1M tokens, used only for the cost cap. Unknown models use the conservative default. */
const PRICE: Record<string, [number, number]> = {
  'flash-lite': [0.1, 0.4],
  flash: [0.3, 2.5],
  pro: [1.25, 10],
};
function price(model: string): [number, number] {
  if (model.includes('flash-lite')) return PRICE['flash-lite']!;
  if (model.includes('flash')) return PRICE.flash!;
  if (model.includes('pro')) return PRICE.pro!;
  return PRICE.pro!;
}

export function estimateCost(model: string, inTok: number, outTok: number): number {
  const [i, o] = price(model);
  return (inTok * i + outTok * o) / 1_000_000;
}

/** Extract the first JSON object/array from a text reply (grounded answers are plain text). */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fenced ? fenced[1]! : text;
  const start = body.search(/[[{]/);
  if (start < 0) throw new Error('no JSON in reply');
  const open = body[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  for (let i = start; i < body.length; i++) {
    const ch = body[i];
    if (inStr) { if (ch === '\\') i++; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === open) depth++;
    else if (ch === close && --depth === 0) return JSON.parse(body.slice(start, i + 1));
  }
  throw new Error('unterminated JSON in reply');
}

export function geminiProvider(apiKey: string): AiProvider {
  const ai = new GoogleGenAI({ apiKey });
  return {
    async generate(req) {
      const parts: ({ text: string } | { inlineData: { mimeType: string; data: string } })[] = [];
      if (req.image) parts.push({ inlineData: { mimeType: req.image.mime, data: req.image.data.toString('base64') } });
      parts.push({ text: req.prompt });
      const structured = !!req.schema && !req.webSearch;
      const res = await ai.models.generateContent({
        model: req.model,
        contents: [{ role: 'user', parts }],
        config: {
          systemInstruction: req.system,
          maxOutputTokens: req.maxOutputTokens ?? 8192,
          abortSignal: AbortSignal.timeout(240_000),
          ...(structured ? { responseMimeType: 'application/json', responseJsonSchema: req.schema } : {}),
          ...(req.webSearch ? { tools: [{ googleSearch: {} }] } : {}),
        },
      });
      const text = res.text ?? '';
      const inT = res.usageMetadata?.promptTokenCount ?? 0;
      const outT = (res.usageMetadata?.candidatesTokenCount ?? 0) + (res.usageMetadata?.thoughtsTokenCount ?? 0);
      const chunks = res.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
      return {
        text,
        json: req.schema ? (structured ? JSON.parse(text) : extractJson(text)) : null,
        usage: { model: req.model, inputTokens: inT, outputTokens: outT, costUsd: estimateCost(req.model, inT, outT) },
        sources: chunks.map((c) => ({ title: c.web?.title ?? '', uri: c.web?.uri ?? '' })).filter((s) => s.uri),
      };
    },
    async listModels() {
      const out: string[] = [];
      const pager = await ai.models.list();
      for await (const m of pager) {
        if (m.name && (m.supportedActions ?? []).includes('generateContent')) out.push(m.name.replace(/^models\//, ''));
      }
      return out.sort();
    },
  };
}
