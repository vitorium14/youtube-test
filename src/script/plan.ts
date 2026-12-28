import { ticksPerDay, type SimParams } from '../sim/params.ts';
import type { SimEvent } from '../sim/run.ts';

export type SceneName = 'title_card' | 'town_overview' | 'outro_card';

export interface PlannedBlock {
  index: number;
  scene: SceneName;
  startTick: number;
  endTick: number;
  startDay: number;
  endDay: number;
  eventIds: number[];
}

/** Ningún bloque narrado cubre más de esto: un time-lapse de 10 días seguidos no se narra. */
const MAX_BLOCK_DAYS = 7;

/**
 * El montaje lo decide esta regla, no el LLM: así el mismo trace da siempre el mismo vídeo.
 *
 * Criterio: los días con un evento importante son frontera; entre dos fronteras se reparte
 * en bloques de como mucho `MAX_BLOCK_DAYS` días. Las tarjetas de inicio y cierre cubren
 * el día 0 y el último día respectivamente.
 */
export function buildEditPlan(params: SimParams, events: SimEvent[]): PlannedBlock[] {
  const perDay = ticksPerDay(params);
  const totalTicks = params.days * perDay;

  const anchors = new Set<number>([0, params.days]);
  for (const event of events) {
    if (event.type === 'day_summary') continue;
    if (event.importance < 0.5) continue;
    anchors.add(Math.min(Math.max(event.day, 0), params.days - 1));
  }
  const days = [...anchors].sort((a, b) => a - b);

  const ranges: [number, number][] = [];
  for (let i = 0; i + 1 < days.length; i++) {
    const from = days[i];
    const to = days[i + 1];
    const span = to - from;
    if (span <= 0) continue;
    const parts = Math.max(1, Math.ceil(span / MAX_BLOCK_DAYS));
    for (let k = 0; k < parts; k++) {
      const a = from + Math.round((span * k) / parts);
      const b = from + Math.round((span * (k + 1)) / parts);
      if (b > a) ranges.push([a, b]);
    }
  }

  const blocks: PlannedBlock[] = [];
  const push = (scene: SceneName, startDay: number, endDay: number): void => {
    const startTick = startDay * perDay;
    const endTick = Math.min(endDay * perDay, totalTicks);
    const eventIds = events
      .filter((event) => event.type !== 'day_summary' && event.day >= startDay && event.day < endDay)
      .map((event) => event.id);
    blocks.push({ index: blocks.length, scene, startTick, endTick, startDay, endDay, eventIds });
  };

  push('title_card', 0, 0);
  for (const [a, b] of ranges) push('town_overview', a, b);
  push('outro_card', params.days - 1, params.days);

  return blocks;
}

/** Las tarjetas no se narran: su duración es fija. */
export const CARD_SECONDS = { title_card: 5.5, outro_card: 6.0 } as const;
