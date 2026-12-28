import { makeRng } from '../core/rng.ts';

export const AUDIO_RATE = 48000;

export interface Stereo {
  left: Float32Array;
  right: Float32Array;
}

/** Curva de tensión muestreada a baja frecuencia (0..1 en función de los segundos). */
export interface TensionCurve {
  step: number;
  values: Float32Array;
}

export function tensionAt(curve: TensionCurve, time: number): number {
  if (curve.values.length === 0) return 0;
  const position = Math.min(Math.max(time / curve.step, 0), curve.values.length - 1);
  const index = Math.floor(position);
  const fraction = position - index;
  const a = curve.values[index];
  const b = curve.values[Math.min(index + 1, curve.values.length - 1)];
  return a + (b - a) * fraction;
}

const CHORD_SECONDS = 8;
/** Am - F - C - G: menor, melancólico y sin sorpresas armónicas. */
const CHORDS = [
  { root: 110.0, notes: [110.0, 130.81, 164.81] },
  { root: 87.31, notes: [87.31, 174.61, 220.0] },
  { root: 130.81, notes: [130.81, 164.81, 261.63] },
  { root: 98.0, notes: [98.0, 123.47, 146.83] },
];

/**
 * Colchón musical procedural: pads que respiran por acorde, sub-bajo con pulso lento y
 * una capa de ruido filtrado. La tensión (fracción infectada en ese instante de la
 * película) abre el brillo, sube el pulso y el ruido. Todo determinista.
 */
export function renderMusic(duration: number, tension: TensionCurve): Stereo {
  const length = Math.ceil(duration * AUDIO_RATE);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const noiseLeft = makeRng(0x51ed);
  const noiseRight = makeRng(0x9e11);
  let lpLeft = 0;
  let lpRight = 0;
  const TAU = Math.PI * 2;

  for (let i = 0; i < length; i++) {
    const t = i / AUDIO_RATE;
    const tensionNow = tensionAt(tension, t);
    const chordIndex = Math.floor(t / CHORD_SECONDS) % CHORDS.length;
    const chord = CHORDS[chordIndex];
    const phase = t % CHORD_SECONDS;
    // Envolvente que sube y baja por acorde: los pads entran y salen solos.
    const swell = 0.35 + 0.65 * (0.5 - 0.5 * Math.cos((TAU * phase) / CHORD_SECONDS));

    let padL = 0;
    let padR = 0;
    for (let n = 0; n < chord.notes.length; n++) {
      const frequency = chord.notes[n];
      const weight = n === 0 ? 0.5 : 0.32;
      padL += Math.sin(TAU * frequency * t) * weight;
      padR += Math.sin(TAU * frequency * 1.003 * t) * weight;
      if (tensionNow > 0.05) {
        padL += Math.sin(TAU * frequency * 2 * t) * 0.18 * tensionNow;
        padR += Math.sin(TAU * frequency * 2.006 * t) * 0.18 * tensionNow;
      }
    }
    padL *= swell * 0.2;
    padR *= swell * 0.2;

    const beat = (t % 2) / 2;
    const pulse = Math.exp(-beat * 6);
    const bass = Math.sin(TAU * (chord.root / 4) * t) * pulse * (0.22 + 0.5 * tensionNow);

    lpLeft += 0.008 * (noiseLeft.next() * 2 - 1 - lpLeft);
    lpRight += 0.008 * (noiseRight.next() * 2 - 1 - lpRight);
    const noiseGain = 0.25 + 0.9 * tensionNow;

    left[i] = padL + bass * 0.32 + lpLeft * noiseGain * 0.2;
    right[i] = padR + bass * 0.32 + lpRight * noiseGain * 0.2;
  }

  return { left, right };
}

export type SfxKind = 'boom' | 'stab' | 'siren' | 'rumble' | 'choir' | 'tick';

export function renderSfx(kind: SfxKind): Float32Array {
  const TAU = Math.PI * 2;
  const rng = makeRng(0x0badc0de);

  const sweep = (duration: number, from: number, to: number, decay: number): Float32Array => {
    const length = Math.ceil(duration * AUDIO_RATE);
    const out = new Float32Array(length);
    let phase = 0;
    for (let i = 0; i < length; i++) {
      const t = i / AUDIO_RATE;
      const progress = t / duration;
      const frequency = from + (to - from) * progress;
      phase += (TAU * frequency) / AUDIO_RATE;
      out[i] = Math.sin(phase) * Math.exp(-t * decay);
    }
    return out;
  };

  switch (kind) {
    case 'boom': {
      const out = sweep(1.8, 95, 38, 2.6);
      for (let i = 0; i < 2400 && i < out.length; i++) {
        out[i] += (rng.next() * 2 - 1) * 0.5 * Math.exp(-i / 600);
      }
      return out;
    }
    case 'stab': {
      const length = Math.ceil(0.7 * AUDIO_RATE);
      const out = new Float32Array(length);
      for (let i = 0; i < length; i++) {
        const t = i / AUDIO_RATE;
        const attack = Math.min(1, t / 0.01);
        const decay = Math.exp(-t * 6);
        out[i] = (Math.sin(TAU * 311.1 * t) + Math.sin(TAU * 329.6 * t)) * 0.5 * attack * decay;
      }
      return out;
    }
    case 'siren': {
      const duration = 2.6;
      const length = Math.ceil(duration * AUDIO_RATE);
      const out = new Float32Array(length);
      let phase = 0;
      for (let i = 0; i < length; i++) {
        const t = i / AUDIO_RATE;
        const sweepPhase = (t % 1.3) / 1.3;
        const frequency = 380 + 380 * Math.sin(Math.PI * sweepPhase);
        phase += (TAU * frequency) / AUDIO_RATE;
        const env = Math.min(1, t / 0.15, (duration - t) / 0.3);
        out[i] = Math.sin(phase) * env * 0.6;
      }
      return out;
    }
    case 'rumble': {
      const duration = 2.6;
      const length = Math.ceil(duration * AUDIO_RATE);
      const out = new Float32Array(length);
      let lp = 0;
      for (let i = 0; i < length; i++) {
        const t = i / AUDIO_RATE;
        lp += 0.012 * (rng.next() * 2 - 1 - lp);
        out[i] = lp * 3.5 * Math.min(1, t / 0.4, (duration - t) / 0.8);
      }
      return out;
    }
    case 'choir': {
      const duration = 4.5;
      const length = Math.ceil(duration * AUDIO_RATE);
      const out = new Float32Array(length);
      const notes = [220, 261.63, 329.63, 440];
      for (let i = 0; i < length; i++) {
        const t = i / AUDIO_RATE;
        const env = Math.min(1, t / 0.9, (duration - t) / 1.4);
        let sum = 0;
        for (const note of notes) sum += Math.sin(TAU * note * t);
        out[i] = (sum / notes.length) * env * 0.7;
      }
      return out;
    }
    case 'tick': {
      const length = Math.ceil(0.08 * AUDIO_RATE);
      const out = new Float32Array(length);
      for (let i = 0; i < length; i++) {
        const t = i / AUDIO_RATE;
        out[i] = Math.sin(TAU * 1400 * t) * Math.exp(-t * 45) * 0.5;
      }
      return out;
    }
  }
}
