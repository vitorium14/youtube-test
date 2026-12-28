import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { SimParams } from './params.ts';
import type { SimResult } from './run.ts';

/**
 * `agents.bin` — posiciones por snapshot, en binario.
 *
 * Cabecera de 24 bytes:
 *   0..5   mágico 'YTSIM1' (ascii)
 *   6..7   uint16 versión del formato
 *   8..11  uint32 número de agentes
 *   12..15 uint32 número de snapshots
 *   16..19 uint32 ticks entre snapshots
 *   20..23 uint32 bytes por snapshot
 *
 * Cada snapshot: uint32 tick, Float32[n] x, Float32[n] y, Uint8[n] estado.
 * Los valores son vistas vivas mientras se simula: el escritor copia.
 */
export const SNAPSHOT_MAGIC = 'YTSIM1';
export const HEADER_BYTES = 24;
export const snapshotBytes = (agents: number): number => 4 + agents * 9;

export interface SnapshotDigest {
  sha256: string;
  bytes: number;
}

export interface SnapshotWriter {
  push(tick: number, x: Float32Array, y: Float32Array, state: Uint8Array): void;
  finish(): SnapshotDigest;
}

function writeAll(fd: number, buffer: Buffer): void {
  let written = 0;
  while (written < buffer.length) {
    written += writeSync(fd, buffer, written, buffer.length - written);
  }
}

export function openSnapshotWriter(
  file: string,
  agents: number,
  snapshotCount: number,
  everyTicks: number,
): SnapshotWriter {
  const fd = openSync(file, 'w');
  const frame = Buffer.allocUnsafe(snapshotBytes(agents));
  const header = Buffer.alloc(HEADER_BYTES);
  header.write(SNAPSHOT_MAGIC, 0, 'ascii');
  header.writeUInt16LE(1, 6);
  header.writeUInt32LE(agents, 8);
  header.writeUInt32LE(snapshotCount, 12);
  header.writeUInt32LE(everyTicks, 16);
  header.writeUInt32LE(frame.length, 20);
  writeAll(fd, header);

  const hash = createHash('sha256');
  hash.update(header);
  let bytes = HEADER_BYTES;
  let pushed = 0;

  return {
    push(tick, x, y, state) {
      frame.writeUInt32LE(tick, 0);
      let offset = 4;
      Buffer.from(x.buffer, x.byteOffset, x.byteLength).copy(frame, offset);
      offset += x.byteLength;
      Buffer.from(y.buffer, y.byteOffset, y.byteLength).copy(frame, offset);
      offset += y.byteLength;
      Buffer.from(state.buffer, state.byteOffset, state.byteLength).copy(frame, offset);
      writeAll(fd, frame);
      hash.update(frame);
      pushed++;
      bytes += frame.length;
    },
    finish() {
      closeSync(fd);
      if (pushed !== snapshotCount) {
        throw new Error(`Se esperaban ${snapshotCount} snapshots y se escribieron ${pushed}`);
      }
      return { sha256: hash.digest('hex'), bytes };
    },
  };
}

export interface Snapshot {
  tick: number;
  x: Float32Array;
  y: Float32Array;
  state: Uint8Array;
}

/** Lee un snapshot concreto de `agents.bin` sin cargar el archivo entero. */
export function readSnapshot(file: string, index: number): Snapshot & { agents: number; snapshotCount: number } {
  const fd = openSync(file, 'r');
  try {
    const header = Buffer.alloc(HEADER_BYTES);
    readSync(fd, header, 0, HEADER_BYTES, 0);
    if (header.toString('ascii', 0, 6) !== SNAPSHOT_MAGIC) {
      throw new Error(`${file} no es un agents.bin de este proyecto`);
    }
    const agents = header.readUInt32LE(8);
    const snapshotCount = header.readUInt32LE(12);
    const frameBytes = header.readUInt32LE(20);
    if (index < 0 || index >= snapshotCount) {
      throw new Error(`Snapshot ${index} fuera de rango (0..${snapshotCount - 1})`);
    }
    const frame = Buffer.allocUnsafe(frameBytes);
    readSync(fd, frame, 0, frameBytes, HEADER_BYTES + index * frameBytes);
    const x = new Float32Array(agents);
    const y = new Float32Array(agents);
    const state = new Uint8Array(agents);
    Buffer.from(x.buffer).set(frame.subarray(4, 4 + agents * 4));
    Buffer.from(y.buffer).set(frame.subarray(4 + agents * 4, 4 + agents * 8));
    state.set(frame.subarray(4 + agents * 8, 4 + agents * 9));
    return { tick: frame.readUInt32LE(0), x, y, state, agents, snapshotCount };
  } finally {
    closeSync(fd);
  }
}

export interface TraceMeta {
  version: number;
  agents: number;
  ticks: number;
  snapshotEveryTicks: number;
  snapshotCount: number;
  patientZero: number;
  params: SimParams;
  files: Record<string, SnapshotDigest>;
  /** sha256 de la lista de ficheros: identifica el trace completo. */
  hash: string;
}

function writeJson(dir: string, name: string, value: unknown): SnapshotDigest {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(join(dir, name), text, 'utf8');
  const buffer = Buffer.from(text, 'utf8');
  return { sha256: createHash('sha256').update(buffer).digest('hex'), bytes: buffer.length };
}

/** Escribe los JSON del trace y el `meta.json` con los hashes. `agents.bin` ya está escrito. */
export function writeTrace(dir: string, result: SimResult, snapshots: SnapshotDigest): TraceMeta {
  mkdirSync(dir, { recursive: true });
  const files: Record<string, SnapshotDigest> = {
    'params.json': writeJson(dir, 'params.json', result.params),
    'town.json': writeJson(dir, 'town.json', result.town),
    'events.json': writeJson(dir, 'events.json', result.events),
    'metrics.json': writeJson(dir, 'metrics.json', result.metrics),
    'agents.bin': snapshots,
  };

  const hash = createHash('sha256');
  for (const [name, digest] of Object.entries(files)) {
    hash.update(`${name}:${digest.sha256}\n`);
  }

  const meta: TraceMeta = {
    version: 1,
    agents: result.params.agents,
    ticks: result.ticks,
    snapshotEveryTicks: result.snapshotEveryTicks,
    snapshotCount: result.snapshotCount,
    patientZero: result.patientZero,
    params: result.params,
    files,
    hash: hash.digest('hex'),
  };

  writeJson(dir, 'meta.json', meta);
  return meta;
}
