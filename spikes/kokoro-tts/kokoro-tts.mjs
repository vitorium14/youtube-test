import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { KokoroTTS } from 'kokoro-js';
import { env, Tensor } from '@huggingface/transformers';
import espeakModule from '@echogarden/espeak-ng-emscripten';
import { phonemize as phonemizeEnRaw } from 'phonemizer';
import ffmpegPath from 'ffmpeg-static';

const SPIKE_ROOT = import.meta.dirname;

export const MODEL_ID = 'shawnahmed/Kokoro-82M-v1.0-ONNX-timestamped';
export const NATIVE_SAMPLE_RATE = 24000;
export const OUTPUT_SAMPLE_RATE = 48000;
export const FRAME_SAMPLES = 600;
export const FRAME_SECONDS = FRAME_SAMPLES / NATIVE_SAMPLE_RATE; // 0.025 s

export const SPANISH_VOICES = {
  ef_dora: { language: 'es', gender: 'female' },
  em_alex: { language: 'es', gender: 'male' },
  em_santa: { language: 'es', gender: 'male' },
};

export const ENGLISH_VOICES = {
  af_heart: { language: 'en-us', gender: 'female' },
  af_bella: { language: 'en-us', gender: 'female' },
  bf_emma: { language: 'en-gb', gender: 'female' },
};

const PUNCT_RE = /(\s*[;:,.!?¡¿—…"«»“”(){}[\]]+\s*)+/g;
const PUNCT_CHARS = new Set(';:,.!?—…"()“”«»¡¿[]{}');
const SPANISH_MAPPINGS = [['tʃ', 'ʧ'], ['dʒ', 'ʤ']];

function splitPunctuation(text) {
  const parts = [];
  let last = 0;
  for (const m of text.matchAll(PUNCT_RE)) {
    if (m.index > last) parts.push({ match: false, text: text.slice(last, m.index) });
    if (m[0].length) parts.push({ match: true, text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ match: false, text: text.slice(last) });
  return parts;
}

let espeakWorkerPromise;
export async function getEspeakWorker() {
  if (!espeakWorkerPromise) {
    espeakWorkerPromise = (async () => {
      const mod = await espeakModule();
      const worker = new mod.eSpeakNGWorker();
      const rc = worker.set_voice('es');
      if (rc !== 0) throw new Error(`eSpeak could not select voice "es" (code ${rc})`);
      return worker;
    })();
  }
  return espeakWorkerPromise;
}

function normalizeEspeakInput(text) {
  return text
    .replace(/[‘’]/g, "'")
    .replace(/«/g, '“')
    .replace(/»/g, '”')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanEspeakIpa(ipa) {
  return ipa
    .replace(/_/g, '')
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tidyPhonemeSpacing(ps) {
  return ps
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s+([,.;:!?…])/g, '$1')
    .replace(/([,.;:!?…])(?=\S)/g, '$1 ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Spanish G2P for Kokoro, mirroring misaki's EspeakG2P(language="es") from Python.
 * Uses the full eSpeak NG WASM build (the `phonemizer` npm package only ships English data).
 */
export async function phonemizeSpanish(text) {
  const worker = await getEspeakWorker();
  const parts = splitPunctuation(normalizeEspeakInput(text));
  let ps = parts.map((part) => {
    if (part.match) return part.text;
    const res = worker.synthesize_ipa(part.text);
    if (res.code !== 0) throw new Error(`eSpeak synthesis failed with code ${res.code}`);
    return cleanEspeakIpa(res.ipa);
  }).join('');

  ps = tidyPhonemeSpacing(ps);
  for (const [from, to] of SPANISH_MAPPINGS) ps = ps.replaceAll(from, to);
  return ps;
}

/**
 * English G2P matching kokoro-js 1.2.1's internal pipeline, which only supports English.
 */
export async function phonemizeEnglish(text, voice = 'af_heart') {
  const parts = splitPunctuation(text);
  const joined = (await Promise.all(parts.map(async (part) => {
    if (part.match) return part.text;
    const lines = await phonemizeEnRaw(part.text, 'en-us');
    return lines.join(' ');
  }))).join('');

  let ps = joined
    .replace(/kəkˈoʊroʊ/g, 'kˈoʊkəɹoʊ')
    .replace(/kəkˈɔːɹəʊ/g, 'kˈəʊkəɹəʊ')
    .replace(/ʤ/g, 'j')
    .replace(/r/g, 'ɹ')
    .replace(/x/g, 'k')
    .replace(/ɫ/g, 'l')
    .replace(/(?<=[a-zɹː])(?=hˈʌndɹɪd)/g, ' ')
    .replace(/ z(?=[;:,.!?¡¿—…"«»“” ]|$)/g, 'z');
  if (voice.startsWith('a')) ps = ps.replace(/(?<=nˈaɪn)ti(?!ː)/g, 'di');
  return ps.trim();
}

export function extractOriginalWords(text) {
  return text
    .split(/\s+/)
    .map((w) => w.replace(/^[.,;:!?…—"“”(){}[\]«»¡¿]+/u, '').replace(/[.,;:!?…—"“”(){}[\]«»¡¿]+$/u, ''))
    .filter((w) => w.length > 0);
}

export function filterToVocab(phonemes, vocab) {
  let filtered = '';
  const dropped = [];
  for (const ch of phonemes) {
    if (Object.hasOwn(vocab, ch)) filtered += ch;
    else dropped.push(ch);
  }
  return { filtered, dropped };
}

/**
 * Derive word timings from the model's native per-token frame durations (pred_dur).
 * pred_dur[i] is the number of 600-sample frames assigned to input_ids[i],
 * where input_ids = [BOS, ...phoneme chars..., EOS].
 */
export function extractChunkWordTimings({ phonemes, predDur, inputIds, waveformLen, vocab, text, startOffsetSec = 0, bosAdjustFrames = 0 }) {
  const { filtered, dropped } = filterToVocab(phonemes, vocab);
  if (predDur.length !== filtered.length + 2) {
    throw new Error(`pred_dur length ${predDur.length} != filtered phonemes ${filtered.length} + 2`);
  }
  if (inputIds.length !== predDur.length) {
    throw new Error(`input_ids length ${inputIds.length} != pred_dur length ${predDur.length}`);
  }
  for (let i = 0; i < filtered.length; i++) {
    const expected = vocab[filtered[i]];
    if (inputIds[i + 1] !== expected) {
      throw new Error(`input_ids[${i + 1}] = ${inputIds[i + 1]} != vocab['${filtered[i]}'] = ${expected}`);
    }
  }

  const prefix = new Float64Array(predDur.length + 1);
  for (let i = 0; i < predDur.length; i++) {
    if (!Number.isFinite(predDur[i])) throw new Error(`non-finite pred_dur[${i}]`);
    prefix[i + 1] = prefix[i] + predDur[i];
  }

  const framesToSec = (frames) => (frames - bosAdjustFrames) * FRAME_SECONDS;
  const phonemeWords = [];
  for (const m of filtered.matchAll(/\S+/g)) {
    let s = m.index;
    let e = s + m[0].length;
    while (s < e && PUNCT_CHARS.has(filtered[s])) s++;
    while (e > s && PUNCT_CHARS.has(filtered[e - 1])) e--;
    if (e <= s) continue;
    const token = filtered.slice(s, e);
    const startFrames = prefix[s + 1];
    const endFrames = prefix[e + 1];
    phonemeWords.push({
      phonemes: token,
      tokenStart: s + 1,
      tokenEnd: e + 1,
      startFrame: startFrames,
      endFrame: endFrames,
      start: startOffsetSec + framesToSec(startFrames),
      end: startOffsetSec + framesToSec(endFrames),
    });
  }

  const originalWords = extractOriginalWords(text);
  const labelsMatch = originalWords.length === phonemeWords.length;
  const words = phonemeWords.map((w, i) => ({
    index: i,
    text: labelsMatch ? originalWords[i] : w.phonemes,
    phonemes: w.phonemes,
    start: w.start,
    end: w.end,
    duration: w.end - w.start,
    startFrame: w.startFrame,
    endFrame: w.endFrame,
  }));

  const totalFrames = prefix[predDur.length];
  const expectedSamples = totalFrames * FRAME_SAMPLES;
  const discrepancySamples = waveformLen - expectedSamples;
  const audioDuration = waveformLen / NATIVE_SAMPLE_RATE;
  const fractional = predDur.some((v) => Math.abs(v - Math.round(v)) > 1e-6);

  return {
    words,
    filtered,
    dropped,
    labelsMatch,
    originalWordCount: originalWords.length,
    totalFrames,
    expectedSamples,
    audioSamples: waveformLen,
    discrepancySamples,
    discrepancySeconds: discrepancySamples / NATIVE_SAMPLE_RATE,
    audioDuration,
    bosFrames: predDur[0],
    eosFrames: predDur[predDur.length - 1],
    predDurFractional: fractional,
    monotonic: words.every((w, i) => i === 0 || w.start >= words[i - 1].end - 1e-9),
    strictlyIncreasingStarts: words.every((w, i) => i === 0 || w.start > words[i - 1].start),
    lastWordBeforeAudioEnd: words.length ? words[words.length - 1].end < startOffsetSec + audioDuration : true,
    trailingGapSeconds: words.length ? (startOffsetSec + audioDuration) - words[words.length - 1].end : 0,
    leadingGapSeconds: words.length ? words[0].start - startOffsetSec : 0,
  };
}

export async function createKokoro({ dtype = 'fp32', cacheDir = path.join(SPIKE_ROOT, '.cache'), onProgress } = {}) {
  env.cacheDir = cacheDir;
  const loadStart = performance.now();
  const tts = await KokoroTTS.from_pretrained(MODEL_ID, {
    dtype,
    device: 'cpu',
    progress_callback: onProgress || undefined,
  });
  const loadMs = performance.now() - loadStart;
  const tokenizerPath = path.join(cacheDir, MODEL_ID, 'tokenizer.json');
  const tokenizerJson = JSON.parse(fs.readFileSync(tokenizerPath, 'utf8'));
  const vocab = tokenizerJson.model.vocab;
  return { tts, vocab, loadMs, dtype };
}

export function loadVoicePack(voice) {
  const p = path.join(SPIKE_ROOT, 'node_modules', 'kokoro-js', 'voices', `${voice}.bin`);
  const buf = fs.readFileSync(p);
  if (buf.byteLength % 4 !== 0) throw new Error(`bad voice pack size for ${voice}: ${buf.byteLength}`);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(ab);
}

export async function runModelChunk(tts, { phonemes, voicePack, speed = 1 }) {
  const enc = await tts.tokenizer(phonemes, { truncation: true });
  const inputIdsTensor = enc.input_ids;
  const n = inputIdsTensor.dims.at(-1);
  const offset = 256 * Math.min(Math.max(n - 2, 0), 509);
  const style = new Tensor('float32', voicePack.slice(offset, offset + 256), [1, 256]);
  const speedTensor = new Tensor('float32', [speed], [1]);
  const out = await tts.model({ input_ids: inputIdsTensor, style, speed: speedTensor });
  return {
    waveform: out.waveform.data,
    predDur: Array.from(out.pred_dur.data, Number),
    inputIds: Array.from(inputIdsTensor.data, Number),
  };
}

export function splitTextIntoChunks(text, maxChars = 320) {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const sentences = clean.split(/(?<=[.!?…])\s+/u).filter((s) => s.trim().length > 0);
  const chunks = [];
  let current = '';
  const pushCurrent = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };
  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      pushCurrent();
      const words = sentence.split(/\s+/);
      let piece = '';
      for (const w of words) {
        if ((piece + ' ' + w).trim().length > maxChars && piece) {
          chunks.push(piece.trim());
          piece = w;
        } else {
          piece = piece ? `${piece} ${w}` : w;
        }
      }
      if (piece.trim()) chunks.push(piece.trim());
      continue;
    }
    if ((current + ' ' + sentence).trim().length > maxChars && current) pushCurrent();
    current = current ? `${current} ${sentence}` : sentence;
  }
  pushCurrent();
  return chunks;
}

export async function synthesizeText(tts, vocab, text, { voice, lang, speed = 1, maxChars = 320, bosAdjustFrames = 0 } = {}) {
  if (!SPANISH_VOICES[voice] && !ENGLISH_VOICES[voice] && !/^[abefhijpz][fm]_/.test(voice)) {
    throw new Error(`Unknown voice: ${voice}`);
  }
  const phonemize = lang === 'es' ? phonemizeSpanish : (t) => phonemizeEnglish(t, voice);
  const voicePack = loadVoicePack(voice);

  const pending = splitTextIntoChunks(text, maxChars);
  const work = [];
  while (pending.length) {
    const chunkText = pending.shift();
    const phonemes = await phonemize(chunkText);
    const { filtered } = filterToVocab(phonemes, vocab);
    if (filtered.length > 510 && chunkText.split(/\s+/).length > 1) {
      const words = chunkText.split(/\s+/);
      const mid = Math.ceil(words.length / 2);
      pending.unshift(words.slice(mid).join(' '), words.slice(0, mid).join(' '));
      continue;
    }
    work.push({ text: chunkText, phonemes });
  }

  const chunkResults = [];
  const audioParts = [];
  const words = [];
  let sampleCursor = 0;
  let totalModelMs = 0;

  for (const chunk of work) {
    const t0 = performance.now();
    const { waveform, predDur, inputIds } = await runModelChunk(tts, { phonemes: chunk.phonemes, voicePack, speed });
    const modelMs = performance.now() - t0;
    totalModelMs += modelMs;

    const startOffsetSec = sampleCursor / NATIVE_SAMPLE_RATE;
    const timing = extractChunkWordTimings({
      phonemes: chunk.phonemes,
      predDur,
      inputIds,
      waveformLen: waveform.length,
      vocab,
      text: chunk.text,
      startOffsetSec,
      bosAdjustFrames,
    });

    audioParts.push(waveform);
    sampleCursor += waveform.length;
    for (const w of timing.words) {
      words.push({ ...w, index: words.length, chunkIndex: chunkResults.length });
    }
    chunkResults.push({
      ...timing,
      text: chunk.text,
      phonemes: chunk.phonemes,
      modelMs,
      waveformSamples: waveform.length,
    });
  }

  const audio = new Float32Array(sampleCursor);
  let off = 0;
  for (const part of audioParts) {
    audio.set(part, off);
    off += part.length;
  }

  const audioDuration = audio.length / NATIVE_SAMPLE_RATE;
  const discrepancySamples = chunkResults.reduce((a, c) => a + Math.abs(c.discrepancySamples), 0);
  const metrics = {
    chunks: chunkResults.length,
    modelMs: totalModelMs,
    audioDuration,
    discrepancySamples,
    discrepancySeconds: discrepancySamples / NATIVE_SAMPLE_RATE,
    wordCount: words.length,
    monotonic: words.every((w, i) => i === 0 || w.start >= words[i - 1].end - 1e-9),
    strictlyIncreasingStarts: words.every((w, i) => i === 0 || w.start > words[i - 1].start),
    lastWordBeforeAudioEnd: words.length ? words[words.length - 1].end < audioDuration : true,
    trailingGapSeconds: words.length ? audioDuration - words[words.length - 1].end : 0,
    leadingGapSeconds: words.length ? words[0].start : 0,
    labelsMatch: chunkResults.every((c) => c.labelsMatch),
    predDurFractional: chunkResults.some((c) => c.predDurFractional),
    chunkWordCounts: chunkResults.map((c) => c.words.length),
  };

  return { audio, sampleRate: NATIVE_SAMPLE_RATE, audioDuration, words, chunks: chunkResults, metrics };
}

export function audioOnsetStats(waveform, sampleRate = NATIVE_SAMPLE_RATE, thresholds = [0.002, 0.005, 0.01, 0.02, 0.05]) {
  const out = {};
  for (const th of thresholds) {
    let first = -1;
    let last = -1;
    for (let i = 0; i < waveform.length; i++) {
      if (Math.abs(waveform[i]) >= th) {
        if (first === -1) first = i;
        last = i;
      }
    }
    out[String(th)] = {
      firstSec: first === -1 ? null : first / sampleRate,
      lastSec: last === -1 ? null : last / sampleRate,
      tailAfterLastSec: last === -1 ? null : (waveform.length - 1 - last) / sampleRate,
    };
  }
  return out;
}

export function writeWavViaFfmpeg(waveform, sampleRate, outPath, targetSampleRate = sampleRate) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kokoro-spike-'));
  const rawPath = path.join(tmpDir, 'audio.f32');
  try {
    const f32 = waveform instanceof Float32Array ? waveform : new Float32Array(waveform);
    fs.writeFileSync(rawPath, Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const args = [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'f32le', '-ar', String(sampleRate), '-ac', '1', '-i', rawPath,
      '-ar', String(targetSampleRate), '-ac', '1', '-c:a', 'pcm_s16le',
      outPath,
    ];
    const res = spawnSync(ffmpegPath, args, { encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`ffmpeg failed (${res.status}): ${res.stderr || res.error}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
