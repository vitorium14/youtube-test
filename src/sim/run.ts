import { makeRng } from '../core/rng.ts';
import { ticksPerDay, type SimParams } from './params.ts';
import { buildTown, type Town } from './town.ts';
import { createWorld, stepWorld, DEAD, HEALTHY, LATENT, ZOMBIE } from './world.ts';

export type EventType =
  | 'patient_zero'
  | 'first_bite'
  | 'first_death'
  | 'curfew'
  | 'district_falls'
  | 'milestone_infected'
  | 'milestone_dead'
  | 'last_human'
  | 'day_summary';

export interface SimEvent {
  id: number;
  tick: number;
  /** Día entero, 0-based. */
  day: number;
  type: EventType;
  /** 0..1. Es lo que usa el montaje para decidir qué se cuenta y con cuánto peso. */
  importance: number;
  /** Datos estructurados e independientes del idioma: el texto lo redacta la capa de guion. */
  details: Record<string, number | string>;
}

export interface DistrictMetrics {
  id: number;
  key: string;
  initial: number;
  healthy: number;
  zombie: number;
}

export interface DayMetrics {
  day: number;
  healthy: number;
  latent: number;
  zombie: number;
  dead: number;
  districts: DistrictMetrics[];
}

export interface SimResult {
  params: SimParams;
  town: Town;
  events: SimEvent[];
  metrics: DayMetrics[];
  patientZero: number;
  ticks: number;
  snapshotEveryTicks: number;
  snapshotCount: number;
}

/** El sink debe COPIAR los arrays: son vistas vivas que el siguiente tick sobrescribe. */
export type SnapshotSink = (tick: number, x: Float32Array, y: Float32Array, state: Uint8Array) => void;

const INFECTED_MILESTONES = [100, 250, 500, 1000, 2000, 3500];
const DEAD_MILESTONES = [100, 500, 1000, 2500];
/** Fracción de población sana por debajo de la cual se da un distrito por perdido. */
const DISTRICT_FALL_THRESHOLD = 0.1;

function scaleImportance(count: number, largest: number): number {
  return Math.round((0.3 + 0.55 * Math.min(1, count / largest)) * 100) / 100;
}

/**
 * Ejecuta la simulación completa y devuelve el trace en memoria.
 * Los snapshots de posiciones salen por `onSnapshot` para no acumular cientos de MB.
 */
export function runSimulation(params: SimParams, onSnapshot?: SnapshotSink): SimResult {
  const perDay = ticksPerDay(params);
  const totalTicks = params.days * perDay;
  const rng = makeRng(params.seed);
  const town = buildTown(params, rng);
  const world = createWorld(params, town, rng);

  const events: SimEvent[] = [];
  let nextEventId = 0;
  const emit = (tick: number, type: EventType, importance: number, details: SimEvent['details']): void => {
    events.push({ id: nextEventId++, tick, day: Math.floor(tick / perDay), type, importance, details });
  };

  const infectedMilestones = INFECTED_MILESTONES.filter((milestone) => milestone < params.agents);
  const deadMilestones = DEAD_MILESTONES.filter((milestone) => milestone < params.agents);
  let nextInfectedMilestone = 0;
  let nextDeadMilestone = 0;
  const fallen = new Uint8Array(town.districts.length);
  let lastHumanEmitted = false;
  const metrics: DayMetrics[] = [];
  let snapshotCount = 0;

  for (let tick = 0; tick < totalTicks; tick++) {
    const report = stepWorld(world, params, tick, rng);

    if (report.patientZeroSpawned) {
      emit(tick, 'patient_zero', 1, { agent: world.patientZero, district: world.district[world.patientZero] });
    }
    if (report.firstBite) {
      emit(tick, 'first_bite', 1, {
        agent: report.firstBite.agent,
        by: report.firstBite.by,
        district: report.firstBite.district,
      });
    }
    if (report.firstDeath) {
      emit(tick, 'first_death', 0.9, { agent: report.firstDeath.agent, district: report.firstDeath.district });
    }
    if (report.curfewStarted) {
      emit(tick, 'curfew', 0.9, {
        infected: world.counts[LATENT] + world.counts[ZOMBIE],
        agents: world.n,
        threshold: params.curfewThreshold,
      });
    }

    const infected = world.counts[LATENT] + world.counts[ZOMBIE];
    while (
      nextInfectedMilestone < infectedMilestones.length &&
      infected >= infectedMilestones[nextInfectedMilestone]
    ) {
      const milestone = infectedMilestones[nextInfectedMilestone++];
      emit(tick, 'milestone_infected', scaleImportance(milestone, infectedMilestones[infectedMilestones.length - 1]), {
        milestone,
        infected,
        healthy: world.counts[HEALTHY],
        zombie: world.counts[ZOMBIE],
      });
    }

    while (
      nextDeadMilestone < deadMilestones.length &&
      world.counts[DEAD] >= deadMilestones[nextDeadMilestone]
    ) {
      const milestone = deadMilestones[nextDeadMilestone++];
      emit(tick, 'milestone_dead', scaleImportance(milestone, deadMilestones[deadMilestones.length - 1]), {
        milestone,
        dead: world.counts[DEAD],
        healthy: world.counts[HEALTHY],
      });
    }

    if (!lastHumanEmitted && world.counts[HEALTHY] + world.counts[LATENT] === 0) {
      lastHumanEmitted = true;
      emit(tick, 'last_human', 1, { dead: world.counts[DEAD], zombie: world.counts[ZOMBIE] });
    }

    if (tick % params.snapshotEveryTicks === 0) {
      onSnapshot?.(tick, world.x, world.y, world.state);
      snapshotCount++;
    }

    if ((tick + 1) % perDay === 0) {
      const day = Math.floor(tick / perDay);
      const districtHealthy = new Int32Array(town.districts.length);
      const districtZombie = new Int32Array(town.districts.length);
      for (let i = 0; i < world.n; i++) {
        const d = world.district[i];
        if (world.state[i] === HEALTHY) districtHealthy[d]++;
        else if (world.state[i] === ZOMBIE) districtZombie[d]++;
      }

      metrics.push({
        day,
        healthy: world.counts[HEALTHY],
        latent: world.counts[LATENT],
        zombie: world.counts[ZOMBIE],
        dead: world.counts[DEAD],
        districts: town.districts.map((district) => ({
          id: district.id,
          key: district.key,
          initial: district.initialPopulation,
          healthy: districtHealthy[district.id],
          zombie: districtZombie[district.id],
        })),
      });

      emit(tick, 'day_summary', 0.1, {
        healthy: world.counts[HEALTHY],
        latent: world.counts[LATENT],
        zombie: world.counts[ZOMBIE],
        dead: world.counts[DEAD],
      });

      for (const district of town.districts) {
        if (fallen[district.id]) continue;
        if (district.initialPopulation === 0) continue;
        if (districtHealthy[district.id] <= district.initialPopulation * DISTRICT_FALL_THRESHOLD) {
          fallen[district.id] = 1;
          emit(tick, 'district_falls', 0.6, {
            district: district.id,
            key: district.key,
            initial: district.initialPopulation,
            healthy: districtHealthy[district.id],
          });
        }
      }
    }
  }

  return {
    params,
    town,
    events,
    metrics,
    patientZero: world.patientZero,
    ticks: totalTicks,
    snapshotEveryTicks: params.snapshotEveryTicks,
    snapshotCount,
  };
}
