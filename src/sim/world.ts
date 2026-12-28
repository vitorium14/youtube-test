import type { Rng } from '../core/rng.ts';
import { ticksPerDay, type SimParams } from './params.ts';
import { cumulativeWeights, pickDistrict, type Town } from './town.ts';

export const HEALTHY = 0;
export const LATENT = 1;
export const ZOMBIE = 2;
export const DEAD = 3;

export const STATE_NAMES = ['healthy', 'latent', 'zombie', 'dead'] as const;

const TAU = Math.PI * 2;

/**
 * Estado completo de la simulación en arrays tipados.
 *
 * Todo es indexado por id de agente y se recorre siempre en orden ascendente. Esa es la
 * condición que hace que el mismo seed dé el mismo trace bit a bit.
 */
export interface World {
  n: number;
  half: number;
  x: Float32Array;
  y: Float32Array;
  homeX: Float32Array;
  homeY: Float32Array;
  workX: Float32Array;
  workY: Float32Array;
  leisureX: Float32Array;
  leisureY: Float32Array;
  district: Uint8Array;
  state: Uint8Array;
  latentAt: Int32Array;
  /** Tick hasta el que el agente sigue huyendo. */
  fleeUntil: Int32Array;
  nextThink: Int32Array;
  nextWander: Int32Array;
  targetX: Float32Array;
  targetY: Float32Array;
  heading: Float32Array;
  speedVar: Float32Array;
  counts: Int32Array;
  bitesTotal: number;
  deathsTotal: number;
  patientZero: number;
  spawned: boolean;
  curfew: boolean;
  // rejilla espacial
  cellSize: number;
  cols: number;
  rows: number;
  cellStart: Int32Array;
  cellOf: Int32Array;
  order: Int32Array;
  cursor: Int32Array;
}

export interface StepReport {
  patientZeroSpawned: boolean;
  firstBite: { agent: number; by: number; district: number } | null;
  firstDeath: { agent: number; district: number } | null;
  curfewStarted: boolean;
}

export function createWorld(params: SimParams, town: Town, rng: Rng): World {
  const n = params.agents;
  const half = params.worldSize / 2;
  const cols = Math.ceil(params.worldSize / params.cellSize);
  const cellTotal = cols * cols;

  const world: World = {
    n,
    half,
    x: new Float32Array(n),
    y: new Float32Array(n),
    homeX: new Float32Array(n),
    homeY: new Float32Array(n),
    workX: new Float32Array(n),
    workY: new Float32Array(n),
    leisureX: new Float32Array(n),
    leisureY: new Float32Array(n),
    district: new Uint8Array(n),
    state: new Uint8Array(n),
    latentAt: new Int32Array(n),
    fleeUntil: new Int32Array(n),
    nextThink: new Int32Array(n),
    nextWander: new Int32Array(n),
    targetX: new Float32Array(n),
    targetY: new Float32Array(n),
    heading: new Float32Array(n),
    speedVar: new Float32Array(n),
    counts: new Int32Array(4),
    bitesTotal: 0,
    deathsTotal: 0,
    patientZero: 0,
    spawned: false,
    curfew: false,
    cellSize: params.cellSize,
    cols,
    rows: cols,
    cellStart: new Int32Array(cellTotal + 1),
    cellOf: new Int32Array(n),
    order: new Int32Array(n),
    cursor: new Int32Array(cellTotal),
  };

  const weights = cumulativeWeights(town);
  const populations = new Int32Array(town.districts.length);

  for (let i = 0; i < n; i++) {
    const home = pickDistrict(town, weights, rng);
    populations[home]++;

    const homeDistrict = town.districts[home];
    const homeAngle = rng.next() * TAU;
    const homeDist = homeDistrict.radius * Math.sqrt(rng.next());
    world.homeX[i] = homeDistrict.cx + Math.cos(homeAngle) * homeDist;
    world.homeY[i] = homeDistrict.cy + Math.sin(homeAngle) * homeDist;

    let work = pickDistrict(town, weights, rng);
    if (work === home) work = (home + 1) % town.districts.length;
    const workDistrict = town.districts[work];
    const workAngle = rng.next() * TAU;
    const workDist = workDistrict.radius * 0.6 * Math.sqrt(rng.next());
    world.workX[i] = workDistrict.cx + Math.cos(workAngle) * workDist;
    world.workY[i] = workDistrict.cy + Math.sin(workAngle) * workDist;

    const leisure = pickDistrict(town, weights, rng);
    const leisureDistrict = town.districts[leisure];
    const leisureAngle = rng.next() * TAU;
    const leisureDist = leisureDistrict.radius * Math.sqrt(rng.next());
    world.leisureX[i] = leisureDistrict.cx + Math.cos(leisureAngle) * leisureDist;
    world.leisureY[i] = leisureDistrict.cy + Math.sin(leisureAngle) * leisureDist;

    world.x[i] = world.homeX[i];
    world.y[i] = world.homeY[i];
    world.district[i] = home;
    world.state[i] = HEALTHY;
    world.speedVar[i] = rng.range(0.85, 1.15);
    world.heading[i] = rng.next() * TAU;
    world.nextThink[i] = i % 2;
    world.nextWander[i] = rng.int(6);
  }

  for (let k = 0; k < town.districts.length; k++) {
    town.districts[k].initialPopulation = populations[k];
  }
  world.counts[HEALTHY] = n;

  // Paciente cero: un habitante cualquiera del distrito 0 (el centro).
  const centristas = populations[0];
  if (centristas > 0) {
    const which = rng.int(centristas);
    let seen = 0;
    for (let i = 0; i < n; i++) {
      if (world.district[i] !== 0) continue;
      if (seen === which) {
        world.patientZero = i;
        break;
      }
      seen++;
    }
  }

  return world;
}

function cellIndex(w: World, x: number, y: number): number {
  let gx = Math.floor((x + w.half) / w.cellSize);
  let gy = Math.floor((y + w.half) / w.cellSize);
  if (gx < 0) gx = 0;
  else if (gx >= w.cols) gx = w.cols - 1;
  if (gy < 0) gy = 0;
  else if (gy >= w.rows) gy = w.rows - 1;
  return gy * w.cols + gx;
}

function rebuildGrid(w: World): void {
  const cells = w.cols * w.rows;
  w.cellStart.fill(0);
  for (let i = 0; i < w.n; i++) {
    const c = cellIndex(w, w.x[i], w.y[i]);
    w.cellOf[i] = c;
    w.cellStart[c + 1]++;
  }
  for (let c = 1; c <= cells; c++) w.cellStart[c] += w.cellStart[c - 1];
  w.cursor.set(w.cellStart.subarray(0, cells));
  for (let i = 0; i < w.n; i++) {
    w.order[w.cursor[w.cellOf[i]]++] = i;
  }
}

/** Agente en estado `want` más cercano a (px, py) dentro de `radius`, o -1. */
function nearestInRadius(w: World, px: number, py: number, want: number, radius: number): number {
  const reach = Math.ceil(radius / w.cellSize);
  let cx = Math.floor((px + w.half) / w.cellSize);
  let cy = Math.floor((py + w.half) / w.cellSize);
  if (cx < 0) cx = 0;
  else if (cx >= w.cols) cx = w.cols - 1;
  if (cy < 0) cy = 0;
  else if (cy >= w.rows) cy = w.rows - 1;

  const y0 = Math.max(0, cy - reach);
  const y1 = Math.min(w.rows - 1, cy + reach);
  const x0 = Math.max(0, cx - reach);
  const x1 = Math.min(w.cols - 1, cx + reach);
  let best = -1;
  let bestD2 = radius * radius;

  for (let gy = y0; gy <= y1; gy++) {
    const rowBase = gy * w.cols;
    for (let gx = x0; gx <= x1; gx++) {
      const c = rowBase + gx;
      const from = w.cellStart[c];
      const to = w.cellStart[c + 1];
      for (let k = from; k < to; k++) {
        const j = w.order[k];
        if (w.state[j] !== want) continue;
        const dx = w.x[j] - px;
        const dy = w.y[j] - py;
        const d2 = dx * dx + dy * dy;
        if (d2 <= bestD2) {
          bestD2 = d2;
          best = j;
        }
      }
    }
  }
  return best;
}

function scheduleTarget(w: World, i: number, hour: number, curfew: boolean): void {
  let tx: number;
  let ty: number;
  if (curfew || hour < 6 || hour >= 21) {
    tx = w.homeX[i];
    ty = w.homeY[i];
  } else if (hour < 14) {
    tx = w.workX[i];
    ty = w.workY[i];
  } else if (hour < 20) {
    tx = w.leisureX[i];
    ty = w.leisureY[i];
  } else {
    tx = w.homeX[i];
    ty = w.homeY[i];
  }
  w.targetX[i] = tx;
  w.targetY[i] = ty;
}

function moveToward(w: World, i: number, speed: number): void {
  const dx = w.targetX[i] - w.x[i];
  const dy = w.targetY[i] - w.y[i];
  const d2 = dx * dx + dy * dy;
  if (d2 < 0.25) return;
  const d = Math.sqrt(d2);
  const step = speed < d ? speed : d;
  let nx = w.x[i] + (dx / d) * step;
  let ny = w.y[i] + (dy / d) * step;
  const limit = w.half - 1;
  if (nx < -limit) nx = -limit;
  else if (nx > limit) nx = limit;
  if (ny < -limit) ny = -limit;
  else if (ny > limit) ny = limit;
  w.x[i] = nx;
  w.y[i] = ny;
}

/** Avanza un tick. Muta `w` y devuelve sólo lo que no se puede deducir de los contadores. */
export function stepWorld(w: World, p: SimParams, tick: number, rng: Rng): StepReport {
  const report: StepReport = {
    patientZeroSpawned: false,
    firstBite: null,
    firstDeath: null,
    curfewStarted: false,
  };

  if (!w.spawned && tick >= p.patientZeroTick) {
    w.spawned = true;
    const i = w.patientZero;
    w.state[i] = ZOMBIE;
    w.counts[HEALTHY]--;
    w.counts[ZOMBIE]++;
    report.patientZeroSpawned = true;
  }

  if (!w.curfew) {
    const infected = w.counts[LATENT] + w.counts[ZOMBIE];
    if (infected / w.n > p.curfewThreshold) {
      w.curfew = true;
      report.curfewStarted = true;
    }
  }

  const hour = ((tick % ticksPerDay(p)) / ticksPerDay(p)) * 24;
  rebuildGrid(w);

  for (let i = 0; i < w.n; i++) {
    const st = w.state[i];
    if (st === DEAD) continue;

    if (st === LATENT && tick - w.latentAt[i] >= p.incubationTicks) {
      w.state[i] = ZOMBIE;
      w.counts[LATENT]--;
      w.counts[ZOMBIE]++;
    }

    if (w.state[i] === ZOMBIE) {
      if (tick >= w.nextThink[i]) {
        w.nextThink[i] = tick + 2;
        const j = nearestInRadius(w, w.x[i], w.y[i], HEALTHY, p.perception);
        if (j >= 0) {
          w.targetX[i] = w.x[j];
          w.targetY[i] = w.y[j];
          const dx = w.x[j] - w.x[i];
          const dy = w.y[j] - w.y[i];
          if (dx * dx + dy * dy <= p.biteRadius * p.biteRadius && rng.chance(p.biteChance)) {
            if (rng.chance(p.fatalChance)) {
              w.state[j] = DEAD;
              w.counts[HEALTHY]--;
              w.counts[DEAD]++;
              w.deathsTotal++;
              if (!report.firstDeath && w.deathsTotal === 1) {
                report.firstDeath = { agent: j, district: w.district[j] };
              }
            } else {
              w.state[j] = LATENT;
              w.latentAt[j] = tick;
              w.counts[HEALTHY]--;
              w.counts[LATENT]++;
              w.bitesTotal++;
              if (w.bitesTotal === 1) {
                report.firstBite = { agent: j, by: i, district: w.district[j] };
              }
            }
          }
        } else {
          if (tick >= w.nextWander[i]) {
            w.heading[i] = rng.next() * TAU;
            w.nextWander[i] = tick + 3 + rng.int(6);
          }
          w.targetX[i] = w.x[i] + Math.cos(w.heading[i]) * p.perception;
          w.targetY[i] = w.y[i] + Math.sin(w.heading[i]) * p.perception;
        }
      }
      moveToward(w, i, p.zombieSpeed * w.speedVar[i]);
      continue;
    }

    // Humano (sano o contagiado que aún no ha convertido).
    if (w.counts[ZOMBIE] > 0 && tick >= w.nextThink[i]) {
      w.nextThink[i] = tick + 2;
      const z = nearestInRadius(w, w.x[i], w.y[i], ZOMBIE, p.fearRadius);
      if (z >= 0) {
        let dx = w.x[i] - w.x[z];
        let dy = w.y[i] - w.y[z];
        const d = Math.hypot(dx, dy) || 1;
        dx /= d;
        dy /= d;
        w.targetX[i] = w.x[i] + dx * p.fearRadius * 2;
        w.targetY[i] = w.y[i] + dy * p.fearRadius * 2;
        w.fleeUntil[i] = tick + 5;
      }
    }
    if (tick >= w.fleeUntil[i]) scheduleTarget(w, i, hour, w.curfew);
    moveToward(w, i, p.humanSpeed * w.speedVar[i]);
  }

  return report;
}
