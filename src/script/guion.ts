import type { SceneName } from './plan.ts';

export interface GuionBlock {
  scene: SceneName;
  props: Record<string, string | number>;
  narration: string;
}

export interface Guion {
  blocks: GuionBlock[];
  raw: string;
}

const KNOWN_SCENES: SceneName[] = ['title_card', 'town_overview', 'outro_card'];

/**
 * Formato: markdown con un bloque por plano.
 *
 * ```md
 * ## town_overview { days: 0-6 }
 * La narración va debajo, hasta el siguiente encabezado.
 * ```
 */
export function parseGuion(source: string): Guion {
  const blocks: GuionBlock[] = [];
  const lines = source.split(/\r?\n/);
  let current: GuionBlock | null = null;
  const text: string[] = [];

  const flush = (): void => {
    if (!current) return;
    current.narration = text.join(' ').replace(/\s+/g, ' ').trim();
    blocks.push(current);
    current = null;
    text.length = 0;
  };

  for (const line of lines) {
    if (line.startsWith('## ')) {
      flush();
      const header = line.slice(3).trim();
      const brace = header.indexOf('{');
      const name = (brace < 0 ? header : header.slice(0, brace)).trim() as SceneName;
      if (!KNOWN_SCENES.includes(name)) {
        throw new Error(`Escena desconocida en el guion: "${name}"`);
      }
      const props: Record<string, string | number> = {};
      if (brace >= 0) {
        const json = header.slice(brace).trim();
        Object.assign(props, JSON.parse(json));
      }
      current = { scene: name, props, narration: '' };
      continue;
    }
    if (line.startsWith('# ')) continue;
    if (current) text.push(line.trim());
  }
  flush();

  return { blocks, raw: source };
}

/** Valida el guion contra el plan antes de gastar tiempo (y créditos) en TTS. */
export function validateGuion(guion: Guion, expectedBlocks: number): string[] {
  const problems: string[] = [];
  if (guion.blocks.length !== expectedBlocks) {
    problems.push(`El guion tiene ${guion.blocks.length} bloques y el plan pide ${expectedBlocks}`);
  }
  guion.blocks.forEach((block, index) => {
    if (block.scene === 'town_overview') {
      if (!block.narration) problems.push(`Bloque ${index}: town_overview sin narración`);
      if (block.narration.length < 40) problems.push(`Bloque ${index}: narración demasiado corta (${block.narration.length})`);
      if (block.narration.length > 700) problems.push(`Bloque ${index}: narración demasiado larga (${block.narration.length})`);
    }
    if (block.scene !== 'town_overview' && !block.props.text) {
      problems.push(`Bloque ${index}: ${block.scene} sin prop text`);
    }
  });
  return problems;
}

export function serializeGuion(blocks: GuionBlock[], title: string): string {
  const out: string[] = [`# ${title}`, ''];
  for (const block of blocks) {
    const props = JSON.stringify(block.props);
    out.push(`## ${block.scene} ${props}`, '');
    if (block.narration) out.push(block.narration, '');
  }
  return out.join('\n');
}
