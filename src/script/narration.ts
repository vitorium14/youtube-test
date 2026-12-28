import type { SimParams } from '../sim/params.ts';
import type { DayMetrics, SimEvent } from '../sim/run.ts';
import { chat, extractJson, MODELS } from './deepseek.ts';
import type { PlannedBlock } from './plan.ts';

const SYSTEM = `Eres el guionista de un canal de YouTube de simulaciones narradas.
Escribes en español de España, en presente, con frases cortas y secas, tono documental
contenido y algo inquietante. Nunca gore, nunca humor.
Reglas duras:
- Cada bloque narra SOLO lo que dicen sus datos. No inventes cifras, distritos ni sucesos.
- PROHIBIDO citar identificadores internos: ni "agente 2182" ni "distrito 0". Di "un vecino",
  "el primero en contagiarse", o el nombre del distrito (centro, norte, sur, este, oeste,
  hospital, escuela, mercado, estacion, barrio).
- No leas el censo como una tabla. Usa como mucho dos cifras por bloque y solo si dicen algo;
  el resto, cuenta lo que significa (que ya nadie sale a la calle, que el mercado esta vacio).
- No empieces todos los bloques con "El dia X"; varia la entrada.
- Cada bloque es un parrafo de 35 a 50 palabras, sin titulares, sin emojis, sin markdown.
- Responde SOLO con JSON: {"texts":["...","..."]} con un texto por bloque, en el MISMO orden en que te los doy.`;

export interface NarrationInput {
  idea: string;
  params: SimParams;
  plan: PlannedBlock[];
  events: SimEvent[];
  metrics: DayMetrics[];
}

function describeBlock(block: PlannedBlock, events: SimEvent[], metrics: DayMetrics[]): string {
  const lines: string[] = [`Bloque ${block.index}: días ${block.startDay} a ${block.endDay} (${block.endDay - block.startDay} días)`];

  const blockEvents = events.filter((event) => block.eventIds.includes(event.id));
  if (blockEvents.length > 0) {
    lines.push('  Sucesos:');
    for (const event of blockEvents) {
      // Los ids internos no se le pasan al modelo: se los inventaria citando "agente 3600".
      const details = Object.entries(event.details)
        .filter(([key]) => key !== 'agent' && key !== 'by' && key !== 'district')
        .map(([key, value]) => `${key}=${value}`)
        .join(' ');
      lines.push(`    - dia ${event.day} ${event.type} ${details}`);
    }
  } else {
    lines.push('  Sin sucesos: narra el paso del tiempo con las cifras.');
  }

  const first = metrics[Math.min(block.startDay, metrics.length - 1)];
  const last = metrics[Math.min(Math.max(block.endDay - 1, 0), metrics.length - 1)];
  lines.push(
    `  Censo al empezar: sanos=${first.healthy} contagiados=${first.latent} zombis=${first.zombie} muertos=${first.dead}`,
  );
  if (block.endDay - block.startDay > 0) {
    lines.push(
      `  Censo al terminar: sanos=${last.healthy} contagiados=${last.latent} zombis=${last.zombie} muertos=${last.dead}`,
    );
  }
  return lines.join('\n');
}

/**
 * Pide a DeepSeek la narración de todos los bloques narrados, en tandas.
 *
 * En tandas porque `deepseek-v4-pro` es un modelo de razonamiento: con 21 bloques de una
 * sola vez se pasó de los 12.000 tokens de salida razonando y devolvió el JSON cortado.
 * Cinco bloques por llamada entran de sobra y encima la narración sale más regular.
 */
export async function writeNarration(input: NarrationInput): Promise<Map<number, string>> {
  const narrated = input.plan.filter((block) => block.scene === 'town_overview');
  const texts = new Map<number, string>();

  for (let start = 0; start < narrated.length; start += 3) {
    const batch = narrated.slice(start, start + 3);
    const prompt = [
      `Idea del vídeo: ${input.idea}`,
      `Pueblo de ${input.params.agents} habitantes. La simulación dura ${input.params.days} días.`,
      `Estos son los bloques ${start + 1} a ${start + batch.length} de ${narrated.length}. Escribe su narración en orden.`,
      '',
      ...batch.map((block) => describeBlock(block, input.events, input.metrics)),
    ].join('\n');

    let lastError = '';
    let done = false;
    for (const model of MODELS) {
      for (let attempt = 1; attempt <= 2 && !done; attempt++) {
        const correction = lastError
          ? `\n\nEl intento anterior falló: ${lastError}. Devuelve exactamente ${batch.length} textos en el array "texts", en orden. No razones de más.`
          : '';
        const reply = await chat(SYSTEM, prompt + correction, 4000, model);
        const estimated = reply.usage
          ? ` (${reply.usage.prompt_tokens} in / ${reply.usage.completion_tokens} out)`
          : '';
        try {
          const parsed = extractJson<{ texts?: string[]; blocks?: { index: number; text: string }[] }>(reply.text);
          const values: string[] = Array.isArray(parsed.texts)
            ? parsed.texts.map((value) => String(value ?? '').replace(/\s+/g, ' ').trim())
            : (parsed.blocks ?? [])
                .slice()
                .sort((a, b) => a.index - b.index)
                .map((block) => String(block.text ?? '').replace(/\s+/g, ' ').trim());

          const usable = values.filter((text) => text.split(' ').length >= 20);
          if (values.length >= batch.length && usable.length >= batch.length) {
            batch.forEach((block, position) => texts.set(block.index, values[position]));
            console.log(`  bloques ${start + 1}-${start + batch.length} listos con ${model}${estimated}`);
            done = true;
            break;
          }
          lastError = `llegaron ${values.length} textos, ${usable.length} con longitud suficiente`;
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
        console.log(`  intento ${attempt} con ${model} rechazado: ${lastError}${estimated}`);
      }
      if (done) break;
    }
    if (!done) throw new Error(`No se pudo narrar los bloques ${start + 1}-${start + batch.length}: ${lastError}`);
  }

  return texts;
}
