import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolveParams, type SimParams } from '../src/sim/params.ts';
import { runSimulation } from '../src/sim/run.ts';

/** Huella de un trace completo: eventos, métricas, pueblo y snapshots. */
function traceDigest(params: SimParams): string {
  const hash = createHash('sha256');
  const result = runSimulation(params, (tick, x, y, state) => {
    hash.update(String(tick));
    hash.update(Buffer.from(x));
    hash.update(Buffer.from(y));
    hash.update(Buffer.from(state));
  });
  hash.update(JSON.stringify(result.events));
  hash.update(JSON.stringify(result.metrics));
  hash.update(JSON.stringify(result.town));
  return hash.digest('hex');
}

const small = resolveParams({ seed: 1234, days: 20, agents: 500, tickMinutes: 30 });

test('el mismo seed produce el mismo trace', () => {
  assert.equal(traceDigest(small), traceDigest(small));
});

test('otro seed produce otro trace', () => {
  const other = resolveParams({ ...small, seed: 999 });
  assert.notEqual(traceDigest(small), traceDigest(other));
});

test('la epidemia arranca y los contadores cuadran', () => {
  const result = runSimulation(small);
  const types = result.events.map((event) => event.type);
  assert.ok(types.includes('patient_zero'), 'falta el paciente cero');
  assert.ok(types.includes('first_bite'), 'el paciente cero no llegó a contagiar a nadie');

  const last = result.metrics[result.metrics.length - 1];
  assert.equal(last.healthy + last.latent + last.zombie + last.dead, small.agents);
  assert.ok(last.zombie + last.dead > 0, 'la epidemia no creció');
});

test('los eventos van en orden de tick y el montaje tiene material', () => {
  const result = runSimulation(small);
  for (let i = 1; i < result.events.length; i++) {
    assert.ok(result.events[i].tick >= result.events[i - 1].tick, 'eventos fuera de orden');
  }
  const important = result.events.filter((event) => event.importance >= 0.5 && event.type !== 'day_summary');
  assert.ok(important.length > 0, 'no hay eventos con importancia suficiente para narrar');
  assert.equal(result.metrics.length, small.days);
});
