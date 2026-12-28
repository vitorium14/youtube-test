import path from 'node:path';
import fs from 'node:fs';
import {
  createKokoro, synthesizeText, audioOnsetStats, writeWavViaFfmpeg,
  NATIVE_SAMPLE_RATE, OUTPUT_SAMPLE_RATE, SPANISH_VOICES, ENGLISH_VOICES,
} from './kokoro-tts.mjs';

const SAMPLES = [
  {
    key: 'dia12',
    lang: 'es',
    voice: 'ef_dora',
    text: 'El día doce, el hospital deja de responder. Nadie sabe cuántos han muerto esta noche.',
  },
  {
    key: 'pueblo',
    lang: 'es',
    voice: 'ef_dora',
    text: 'Un pueblo de cinco mil habitantes. Nada pasa durante un día entero.',
  },
  {
    key: 'dia12',
    lang: 'es',
    voice: 'em_alex',
    text: 'El día doce, el hospital deja de responder. Nadie sabe cuántos han muerto esta noche.',
  },
  {
    key: 'pueblo',
    lang: 'es',
    voice: 'em_alex',
    text: 'Un pueblo de cinco mil habitantes. Nada pasa durante un día entero.',
  },
  {
    key: 'dia12',
    lang: 'es',
    voice: 'em_santa',
    text: 'El día doce, el hospital deja de responder. Nadie sabe cuántos han muerto esta noche.',
  },
  {
    key: 'pueblo',
    lang: 'es',
    voice: 'em_santa',
    text: 'Un pueblo de cinco mil habitantes. Nada pasa durante un día entero.',
  },
  {
    key: 'day12',
    lang: 'en',
    voice: 'af_heart',
    text: 'On day twelve, the hospital stops responding. Nobody knows how many died tonight.',
  },
  {
    key: 'town',
    lang: 'en',
    voice: 'af_heart',
    text: 'A town of five thousand people. Nothing happens for a whole day.',
  },
];

const ROOT = import.meta.dirname;
const samplesDir = path.join(ROOT, 'samples');
const nativeDir = path.join(samplesDir, 'native-24k');
fs.mkdirSync(nativeDir, { recursive: true });

const { tts, vocab, loadMs, dtype } = await createKokoro({ dtype: 'fp32' });
console.log(`Model: ${dtype}, vocab=${Object.keys(vocab).length}, load=${loadMs.toFixed(0)} ms`);

const report = {
  model: 'shawnahmed/Kokoro-82M-v1.0-ONNX-timestamped',
  dtype,
  nativeSampleRate: NATIVE_SAMPLE_RATE,
  outputSampleRate: OUTPUT_SAMPLE_RATE,
  loadMs,
  voices: { spanish: SPANISH_VOICES, english: ENGLISH_VOICES },
  samples: [],
};

for (const sample of SAMPLES) {
  const wallStart = performance.now();
  const result = await synthesizeText(tts, vocab, sample.text, {
    voice: sample.voice,
    lang: sample.lang,
    speed: 1,
  });
  const wallMs = performance.now() - wallStart;
  const basename = `${sample.lang}_${sample.voice}_${sample.key}`;
  const wav48 = path.join(samplesDir, `${basename}.wav`);
  const wav24 = path.join(nativeDir, `${basename}.wav`);
  writeWavViaFfmpeg(result.audio, NATIVE_SAMPLE_RATE, wav48, OUTPUT_SAMPLE_RATE);
  writeWavViaFfmpeg(result.audio, NATIVE_SAMPLE_RATE, wav24, NATIVE_SAMPLE_RATE);

  const onset = audioOnsetStats(result.audio);
  const firstWord = result.words[0];
  const detectedOnset = onset['0.01'].firstSec;
  const entry = {
    file48: path.relative(ROOT, wav48).replaceAll('\\', '/'),
    file24: path.relative(ROOT, wav24).replaceAll('\\', '/'),
    lang: sample.lang,
    voice: sample.voice,
    text: sample.text,
    charCount: sample.text.length,
    wallMs: +wallMs.toFixed(1),
    metrics: result.metrics,
    rtf: +(result.audioDuration / (wallMs / 1000)).toFixed(2),
    onset,
    firstWordStartVsOnsetMs: detectedOnset === null ? null : +((firstWord.start - detectedOnset) * 1000).toFixed(1),
    words: result.words.map((w) => ({
      index: w.index,
      text: w.text,
      phonemes: w.phonemes,
      start: +w.start.toFixed(4),
      end: +w.end.toFixed(4),
      duration: +w.duration.toFixed(4),
    })),
  };
  report.samples.push(entry);
  console.log(
    `${basename.padEnd(20)} ${result.audioDuration.toFixed(2)}s audio, ${wallMs.toFixed(0)}ms wall (${entry.rtf.toFixed(2)}x), ` +
    `words=${result.words.length}, monotonic=${result.metrics.monotonic}, ` +
    `lastEnd<audio=${result.metrics.lastWordBeforeAudioEnd}, ` +
    `frameDiff=${result.metrics.discrepancySamples} samples, onsetErr=${entry.firstWordStartVsOnsetMs}ms`
  );
}

fs.writeFileSync(path.join(ROOT, 'report.json'), JSON.stringify(report, null, 2));
console.log(`\nWrote ${report.samples.length * 2} WAVs to samples/ and report.json`);
