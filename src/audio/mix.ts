import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DayMetrics, SimEvent } from '../sim/run.ts';
import { filmToSimTick, simTickToFilm, type Timeline } from '../timeline/build.ts';
import { AUDIO_RATE, renderMusic, renderSfx, type SfxKind, type Stereo, type TensionCurve } from './synth.ts';

const VOICE_GAIN = 0.95;
const MUSIC_GAIN = 0.55;
/** Cuanto baja la música mientras alguien habla. */
const DUCK_GAIN = 0.35;
const DUCK_RAMP = 0.18;
const SFX_GAIN = 0.42;
/** Separación mínima entre efectos, para que un brote no dispare veinte a la vez. */
const SFX_MIN_GAP = 1.5;

const SFX_BY_EVENT: Record<string, SfxKind> = {
  patient_zero: 'boom',
  first_bite: 'stab',
  first_death: 'stab',
  curfew: 'siren',
  milestone_infected: 'boom',
  milestone_dead: 'rumble',
  district_falls: 'rumble',
  last_human: 'choir',
};

export interface MixInput {
  timeline: Timeline;
  cacheDir: string;
  events: SimEvent[];
  metrics: DayMetrics[];
  ticksPerDay: number;
  agents: number;
  music?: boolean;
  sfx?: boolean;
}

function tensionCurve(input: MixInput): TensionCurve {
  const step = 0.5;
  const count = Math.ceil(input.timeline.duration / step) + 1;
  const values = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const time = i * step;
    const tick = filmToSimTick(input.timeline, time);
    const day = Math.min(Math.floor(tick / input.ticksPerDay), input.metrics.length - 1);
    const dayMetrics = input.metrics[Math.max(day, 0)];
    values[i] = (dayMetrics.latent + dayMetrics.zombie) / input.agents;
  }
  return { step, values };
}

export function mixAudio(input: MixInput): Stereo {
  const length = Math.ceil(input.timeline.duration * AUDIO_RATE);
  const left = new Float32Array(length);
  const right = new Float32Array(length);

  // 1. Música, con la tensión siguiendo la curva de la epidemia.
  if (input.music !== false) {
    const music = renderMusic(input.timeline.duration, tensionCurve(input));
    const duck = buildDuckEnvelope(input, length);
    for (let i = 0; i < length; i++) {
      const gain = MUSIC_GAIN * duck[i];
      left[i] += music.left[i] * gain;
      right[i] += music.right[i] * gain;
    }
  }

  // 2. Voz: cada bloque de locución en su offset exacto, en muestras.
  for (const block of input.timeline.blocks) {
    if (!block.audioKey) continue;
    const file = join(input.cacheDir, `${block.audioKey}.f32`);
    if (!existsSync(file)) throw new Error(`Falta el audio cacheado ${file}`);
    const raw = readFileSync(file);
    const pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
    const offset = Math.round(block.narrationStart * AUDIO_RATE);
    for (let i = 0; i < pcm.length; i++) {
      const index = offset + i;
      if (index >= length) break;
      const sample = pcm[i] * VOICE_GAIN;
      left[index] += sample;
      right[index] += sample;
    }
  }

  // 3. Efectos: uno por evento, con limite de densidad.
  if (input.sfx !== false) {
    let lastSfx = -Infinity;
    const ordered = input.events
      .filter((event) => event.type !== 'day_summary' && event.importance >= 0.5 && SFX_BY_EVENT[event.type])
      .sort((a, b) => a.tick - b.tick);
    for (const event of ordered) {
      const filmTime = simTickToFilm(input.timeline, event.tick + 1);
      if (filmTime < 0 || filmTime - lastSfx < SFX_MIN_GAP) continue;
      lastSfx = filmTime;
      const sfx = renderSfx(SFX_BY_EVENT[event.type]);
      const offset = Math.round(filmTime * AUDIO_RATE);
      const gain = SFX_GAIN * (0.5 + event.importance * 0.5);
      for (let i = 0; i < sfx.length; i++) {
        const index = offset + i;
        if (index >= length) break;
        const sample = sfx[i] * gain;
        left[index] += sample;
        right[index] += sample;
      }
    }
  }

  // 4. Techo de seguridad: evita clipping sin tocar la dinámica.
  let peak = 0;
  for (let i = 0; i < length; i++) {
    const value = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    if (value > peak) peak = value;
  }
  if (peak > 0.95) {
    const scale = 0.95 / peak;
    for (let i = 0; i < length; i++) {
      left[i] *= scale;
      right[i] *= scale;
    }
  }

  return { left, right };
}

/** Ganancia de la música: baja en rampa mientras hay voz y vuelve a subir al terminar. */
function buildDuckEnvelope(input: MixInput, length: number): Float32Array {
  const envelope = new Float32Array(length).fill(1);
  const ramp = Math.round(DUCK_RAMP * AUDIO_RATE);
  for (const block of input.timeline.blocks) {
    if (!block.audioKey) continue;
    const from = Math.round(block.narrationStart * AUDIO_RATE);
    const to = Math.round((block.narrationStart + block.narrationDuration) * AUDIO_RATE);
    for (let i = Math.max(0, from - ramp); i < Math.min(length, to + ramp); i++) {
      let gain = DUCK_GAIN;
      if (i < from) gain = 1 + (DUCK_GAIN - 1) * ((i - (from - ramp)) / ramp);
      else if (i > to) gain = DUCK_GAIN + (1 - DUCK_GAIN) * ((i - to) / ramp);
      if (gain < envelope[i]) envelope[i] = gain;
    }
  }
  return envelope;
}

/** WAV PCM 16 bits estéreo a 48 kHz. */
export function writeWav(file: string, stereo: Stereo): void {
  const channels = 2;
  const bytesPerSample = 2;
  const dataBytes = stereo.left.length * channels * bytesPerSample;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(AUDIO_RATE, 24);
  buffer.writeUInt32LE(AUDIO_RATE * channels * bytesPerSample, 28);
  buffer.writeUInt16LE(channels * bytesPerSample, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);

  let offset = 44;
  for (let i = 0; i < stereo.left.length; i++) {
    buffer.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(stereo.left[i] * 32767))), offset);
    buffer.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(stereo.right[i] * 32767))), offset + 2);
    offset += 4;
  }
  writeFileSync(file, buffer);
}
