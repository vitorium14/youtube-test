import type { Rng } from '../core/rng.ts';
import type { SimParams } from './params.ts';

/** Identificadores estables; el texto visible sale de la tabla de idioma, no de aquí. */
export const DISTRICT_KEYS = [
  'centro',
  'norte',
  'sur',
  'este',
  'oeste',
  'hospital',
  'escuela',
  'mercado',
  'estacion',
  'barrio',
] as const;

export interface District {
  id: number;
  key: string;
  cx: number;
  cy: number;
  radius: number;
  /** Peso relativo de población; los distritos no están equilibrados a propósito. */
  weight: number;
  initialPopulation: number;
}

export interface Town {
  worldSize: number;
  districts: District[];
}

export function buildTown(params: SimParams, rng: Rng): Town {
  const count = params.districts;
  const side = Math.ceil(Math.sqrt(count));
  const span = params.worldSize * 0.8;
  const step = span / side;
  const districts: District[] = [];

  for (let k = 0; k < count; k++) {
    const gx = k % side;
    const gy = Math.floor(k / side);
    const jitter = step * 0.15;
    districts.push({
      id: k,
      key: DISTRICT_KEYS[k] ?? `distrito-${k}`,
      cx: -span / 2 + step * (gx + 0.5) + rng.range(-jitter, jitter),
      cy: -span / 2 + step * (gy + 0.5) + rng.range(-jitter, jitter),
      radius: step * 0.42,
      weight: 0.6 + rng.next() * 0.8,
      initialPopulation: 0,
    });
  }

  return { worldSize: params.worldSize, districts };
}

/** Elige distrito por peso, con acumulados en orden de índice (determinista). */
export function pickDistrict(town: Town, weights: Float64Array, rng: Rng): number {
  const r = rng.next() * weights[weights.length - 1];
  for (let k = 0; k < weights.length; k++) {
    if (r < weights[k]) return k;
  }
  return weights.length - 1;
}

export function cumulativeWeights(town: Town): Float64Array {
  const cumulative = new Float64Array(town.districts.length);
  let running = 0;
  for (let k = 0; k < town.districts.length; k++) {
    running += town.districts[k].weight;
    cumulative[k] = running;
  }
  return cumulative;
}
