/**
 * Parámetros de la simulación. Todo lo que cambia el comportamiento está aquí y se guarda
 * en `trace/meta.json`, para que un trace se pueda reproducir sin adivinar nada.
 */
export interface SimParams {
  seed: number;
  days: number;
  agents: number;
  /** Duración de un tick en minutos de simulación. Debe dividir 1440. */
  tickMinutes: number;
  /** Cada cuántos ticks se guarda un snapshot de posiciones (el render interpola entre ellos). */
  snapshotEveryTicks: number;
  districts: number;
  worldSize: number;
  /** Tamaño de celda de la rejilla espacial. Cambia la velocidad, no el resultado. */
  cellSize: number;
  /** Tick en que aparece el paciente cero. */
  patientZeroTick: number;
  biteRadius: number;
  /** Probabilidad de contagiar en un contacto con un humano al alcance. */
  biteChance: number;
  /** Probabilidad de que el ataque mate en vez de contagiar. */
  fatalChance: number;
  /** Ticks que tarda un contagiado en convertirse en zombi. */
  incubationTicks: number;
  zombieSpeed: number;
  humanSpeed: number;
  /** Radio en el que un zombi detecta humanos. */
  perception: number;
  /** Radio en el que un humano ve zombis y huye. */
  fearRadius: number;
  /** Fracción de infectados que activa el toque de queda. */
  curfewThreshold: number;
}

export type PartialSimParams = Partial<SimParams>;

export const DEFAULT_PARAMS: SimParams = {
  seed: 7,
  days: 100,
  agents: 5000,
  tickMinutes: 30,
  snapshotEveryTicks: 2,
  districts: 10,
  worldSize: 300,
  cellSize: 12,
  patientZeroTick: 8,
  biteRadius: 3,
  /** Baja a propósito: con valores altos el pueblo entero cae en 4 días y no hay historia. */
  biteChance: 0.006,
  fatalChance: 0.25,
  /** 24 h de incubación: el contagiado sigue su vida y lleva el brote a su casa. */
  incubationTicks: 48,
  zombieSpeed: 8,
  humanSpeed: 30,
  perception: 6,
  fearRadius: 10,
  curfewThreshold: 0.02,
};

/** Valida y aplica los valores por defecto. Falla con un mensaje claro, no a medias. */
export function resolveParams(partial: PartialSimParams = {}): SimParams {
  const params: SimParams = { ...DEFAULT_PARAMS };
  for (const key of Object.keys(partial) as (keyof SimParams)[]) {
    const value = partial[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Parámetro inválido ${String(key)}: ${String(value)}`);
    }
    params[key] = value;
  }

  const fail = (message: string): never => {
    throw new Error(`Parámetros inválidos: ${message}`);
  };

  if (1440 % params.tickMinutes !== 0) {
    fail(`tickMinutes (${params.tickMinutes}) debe dividir 1440 (usa 10, 15, 20, 30 o 60)`);
  }
  if (params.agents < 10) fail('agents debe ser al menos 10');
  if (params.days < 1) fail('days debe ser al menos 1');
  if (params.districts < 1) fail('districts debe ser al menos 1');
  if (params.snapshotEveryTicks < 1) fail('snapshotEveryTicks debe ser al menos 1');
  if (params.worldSize <= 0) fail('worldSize debe ser positivo');
  if (params.cellSize <= 0) fail('cellSize debe ser positivo');
  if (params.biteChance < 0 || params.biteChance > 1) fail('biteChance está en [0,1]');
  if (params.fatalChance < 0 || params.fatalChance > 1) fail('fatalChance está en [0,1]');
  if (params.curfewThreshold < 0 || params.curfewThreshold > 1) fail('curfewThreshold está en [0,1]');
  if (params.perception <= 0) fail('perception debe ser positivo');
  if (params.incubationTicks < 0) fail('incubationTicks no puede ser negativo');

  return params;
}

export function ticksPerDay(params: SimParams): number {
  return 1440 / params.tickMinutes;
}
