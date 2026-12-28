import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import espeakModule from '@echogarden/espeak-ng-emscripten';
import { KokoroTTS } from 'kokoro-js';

export const SAMPLE_RATE = 48000;
const NATIVE_RATE = 24000;
const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const DTYPE = 'q8';
/** Idioma de espeak-ng para las fonemas. `es` = español de España. */
const ESPEAK_VOICE = 'es';

/** Las tres voces españolas de Kokoro v1.0. */
export const VOICES = ['ef_dora', 'em_alex', 'em_santa'] as const;
export type Voice = (typeof VOICES)[number];

export interface WordTiming {
  text: string;
  start: number;
  end: number;
}

export interface Speech {
  key: string;
  /** PCM mono a 48 kHz. */
  pcm: Float32Array;
  duration: number;
  words: WordTiming[];
  cached: boolean;
}

interface EspeakWordEvent {
  word: string;
  start: number;
  end: number;
}

type EspeakRuntime = {
  eSpeakNGWorker: new () => {
    set_voice(name: string): void;
    synthesize_and_get_phonemes(text: string, callback: () => boolean): string;
    synthesize(text: string, callback: (audio: Int16Array, events: unknown[]) => boolean): void;
    get_samplerate(): number;
  };
};

let espeak: EspeakRuntime | null = null;
let model: KokoroTTS | null = null;

async function loadEspeak(): Promise<EspeakRuntime> {
  if (espeak) return espeak;
  const require = createRequire(import.meta.url);
  const dir = dirname(require.resolve('@echogarden/espeak-ng-emscripten'));
  espeak = (await (espeakModule as unknown as (options: { locateFile: (name: string) => string }) => Promise<EspeakRuntime>)({
    locateFile: (name) => join(dir, name),
  })) as EspeakRuntime;
  return espeak;
}

async function loadModel(): Promise<KokoroTTS> {
  if (model) return model;
  model = await KokoroTTS.from_pretrained(MODEL_ID, { dtype: DTYPE, device: 'cpu' });
  return model;
}

/**
 * Reparto proporcional a las letras, con extra para las palabras que cierran frase.
 * Sólo se usa si espeak no devuelve eventos de palabra.
 */
export function estimateWords(text: string, duration: number): WordTiming[] {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const weights = tokens.map((token) => {
    const letters = token.replace(/[^\p{L}\p{N}]/gu, '').length || 1;
    const pause = /[.,;:!?]$/.test(token) ? 3 : 0;
    return letters + pause;
  });
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let cursor = 0;
  return tokens.map((token, index) => {
    const span = (weights[index] / total) * duration;
    const word = { text: token, start: cursor, end: cursor + span };
    cursor += span;
    return word;
  });
}

/**
 * Fonemas IPA en español con espeak-ng.
 *
 * `kokoro-js` trae su propio fonemizador, pero está limitado al inglés (su wasm no incluye
 * los diccionarios de otros idiomas). El emscripten de EchoGarden sí los trae completos,
 * y su salida IPA va directa al tokenizador de Kokoro sin pasar por ese fonemizador.
 *
 * Devuelve las fonemas y los eventos de palabra de espeak, que sirven para estimar
 * cuándo se dice cada palabra.
 */
async function phonemize(text: string): Promise<{ phonemes: string; words: EspeakWordEvent[]; totalSeconds: number }> {
  const runtime = await loadEspeak();
  const worker = new runtime.eSpeakNGWorker();
  worker.set_voice(ESPEAK_VOICE);

  // El callback tiene que devolver false: devolver true corta la síntesis a mitad de frase.
  const raw = worker.synthesize_and_get_phonemes(text, () => false);
  // espeak escribe un `_` entre fonemas ambiguos dentro de una palabra; el tokenizador de
  // Kokoro no lo conoce. Los espacios entre palabras se conservan.
  const phonemes = raw
    .split('\n')
    .map((line) => line.replace(/_/g, ''))
    .filter((line) => line.length > 0)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

  let words: EspeakWordEvent[] = [];
  let totalSeconds = 0;
  try {
    // espeak llama al callback varias veces, una por trozo: hay que acumular, no asignar.
    worker.synthesize(text, (audio, events) => {
      totalSeconds += audio.length / worker.get_samplerate();
      for (const event of events as {
        type: string;
        text_position: number;
        word_length: number;
        audio_position: number;
      }[]) {
        if (event.type !== 'word' || event.word_length <= 0) continue;
        words.push({
          word: text.slice(event.text_position, event.text_position + event.word_length).trim(),
          start: event.audio_position / 1000,
          end: event.audio_position / 1000,
        });
      }
      return true;
    });
  } catch {
    words = [];
  }

  return { phonemes, words, totalSeconds };
}

/** Reescala los eventos de espeak (su voz, su reloj) a la duración real de Kokoro. */
function scaleWords(
  events: EspeakWordEvent[],
  espeakSeconds: number,
  duration: number,
  text: string,
): WordTiming[] {
  if (events.length === 0 || espeakSeconds <= 0) return estimateWords(text, duration);
  const expected = text.trim().split(/\s+/).filter(Boolean).length;
  if (events.length < expected * 0.5) return estimateWords(text, duration);
  const factor = duration / espeakSeconds;
  return events.map((event, index) => {
    const start = Math.min(event.start * factor, duration);
    const next = index + 1 < events.length ? events[index + 1].start * factor : duration;
    return { text: event.word, start, end: Math.max(next, start + 0.05) };
  });
}

/** Interpolación lineal de 24 kHz a 48 kHz. Determinista y suficiente para voz. */
function resample(input: Float32Array, from: number, to: number): Float32Array {
  const ratio = from / to;
  const length = Math.floor((input.length - 1) / ratio);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const position = i * ratio;
    const index = Math.floor(position);
    const fraction = position - index;
    const a = input[index];
    const b = input[Math.min(index + 1, input.length - 1)];
    output[i] = a + (b - a) * fraction;
  }
  return output;
}

export interface SpeakOptions {
  voice: Voice;
  speed?: number;
  cacheDir: string;
}

/** Sintetiza con Kokoro y cachea por hash de (modelo, voz, velocidad, texto). */
export async function speak(text: string, options: SpeakOptions): Promise<Speech> {
  const speed = options.speed ?? 1;
  const key = createHash('sha256')
    .update(`kokoro|${MODEL_ID}|${DTYPE}|${ESPEAK_VOICE}|${options.voice}|${speed}|${text}`)
    .digest('hex')
    .slice(0, 24);
  const pcmFile = join(options.cacheDir, `${key}.f32`);
  const metaFile = join(options.cacheDir, `${key}.json`);

  if (existsSync(pcmFile) && existsSync(metaFile)) {
    const raw = readFileSync(pcmFile);
    const pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
    const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as { duration: number; words: WordTiming[] };
    return { key, pcm, duration: meta.duration, words: meta.words, cached: true };
  }

  const tts = await loadModel();
  const { phonemes, words: espeakWords, totalSeconds } = await phonemize(text);
  const mutable = tts as unknown as {
    tokenizer: (input: string, options: { truncation: boolean }) => { input_ids: { data: ArrayLike<bigint | number>; dims: number[] } };
    generate_from_ids: (ids: unknown, options: { voice: string; speed: number }) => Promise<{ audio: Float32Array }>;
  };
  const encoded = mutable.tokenizer(phonemes, { truncation: true });
  const audio = await mutable.generate_from_ids(encoded.input_ids, { voice: options.voice, speed });
  const pcm = resample(audio.audio, NATIVE_RATE, SAMPLE_RATE);
  const duration = pcm.length / SAMPLE_RATE;
  const words = scaleWords(espeakWords, totalSeconds, duration, text);

  mkdirSync(options.cacheDir, { recursive: true });
  writeFileSync(pcmFile, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  writeFileSync(
    metaFile,
    JSON.stringify({ text, voice: options.voice, speed, phonemes, duration, words }, null, 2),
  );
  return { key, pcm, duration, words, cached: false };
}
