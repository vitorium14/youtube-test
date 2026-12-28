import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ENDPOINT = 'https://api.deepseek.com/chat/completions';
/** En orden de preferencia: `flash` razona mucho menos y no agota el cupo de salida; `v4-pro` queda como reserva. */
export const MODELS = ['deepseek-flash', 'deepseek-v4-pro'] as const;

/** Lee la clave del entorno o de `~/.ytstudio/env`, que es donde vive (fuera del repo). */
export function readDeepSeekKey(): string | null {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  const file = join(homedir(), '.ytstudio', 'env');
  if (!existsSync(file)) return null;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    if (trimmed.slice(0, eq).trim() === 'DEEPSEEK_API_KEY') return trimmed.slice(eq + 1).trim();
  }
  return null;
}

export interface DeepSeekReply {
  text: string;
  usage?: { prompt_tokens: number; completion_tokens: number };
}

/**
 * Una llamada de chat a DeepSeek.
 *
 * Los dos modelos disponibles son de razonamiento: gastan `max_tokens` en
 * `reasoning_content` antes de escribir `content`, así que hay que dejar margen de sobra.
 * El prompt se manda con lo estable primero para aprovechar la caché.
 */
export async function chat(system: string, user: string, maxTokens = 8000, model: string = MODELS[0]): Promise<DeepSeekReply> {
  const key = readDeepSeekKey();
  if (!key) throw new Error('Falta DEEPSEEK_API_KEY (entorno o ~/.ytstudio/env)');

  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      max_tokens: maxTokens,
      temperature: 1.1,
    }),
  });

  if (!response.ok) {
    throw new Error(`DeepSeek respondió ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }

  const data = (await response.json()) as {
    choices?: { message?: { content?: string } }[];
    usage?: { prompt_tokens: number; completion_tokens: number };
  };
  return { text: data.choices?.[0]?.message?.content ?? '', usage: data.usage };
}

/** Extrae el primer objeto JSON del texto aunque venga envuelto en ```json o con prosa. */
export function extractJson<T>(text: string): T {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('La respuesta no contiene JSON');
  return JSON.parse(candidate.slice(start, end + 1)) as T;
}
