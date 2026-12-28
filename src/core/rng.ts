/**
 * PRNG determinista. Todo el proyecto genera aleatoriedad por aquí: `Math.random()`
 * está prohibido en `src/sim` y en `src/scenes` porque rompe la reproducibilidad.
 */
export interface Rng {
  /** float en [0, 1) */
  next(): number;
  /** entero en [0, maxExclusive) */
  int(maxExclusive: number): number;
  /** float en [min, max) */
  range(min: number, max: number): number;
  chance(probability: number): boolean;
}

export function makeRng(seed: number): Rng {
  let state = (seed >>> 0) || 0x9e3779b9;

  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  return {
    next,
    int: (maxExclusive) => Math.floor(next() * maxExclusive),
    range: (min, max) => min + next() * (max - min),
    chance: (probability) => next() < probability,
  };
}
