import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createKokoro, synthesizeText } from './kokoro-tts.mjs';

const ES_SENTENCES = [
  'El día doce, el hospital deja de responder. Nadie sabe cuántos han muerto esta noche.',
  'Un pueblo de cinco mil habitantes. Nada pasa durante un día entero.',
  'Al atardecer, alguien muerde a otra persona en la plaza del centro.',
  'La infección avanza despacio al principio y luego se acelera sin control.',
  'El ayuntamiento cierra las calles y pide calma a la población.',
  'En la gráfica se ven los primeros contagios y las primeras muertes.',
  'Los agentes sanos huyen del centro mientras el contador de días sigue subiendo.',
  'Cada línea de la tabla es una persona que estaba viva esta mañana.',
  'La cámara se acerca al distrito donde empezó todo, horas antes del primer caso.',
  'Cuando cae la noche, las luces de las casas se apagan una detrás de otra.',
];

const EN_SENTENCES = [
  'On day twelve, the hospital stops responding. Nobody knows how many died tonight.',
  'A town of five thousand people. Nothing happens for a whole day.',
  'At sunset, someone bites another person in the town square.',
  'The infection spreads slowly at first, then accelerates out of control.',
  'The town council closes the streets and asks the population to stay calm.',
  'The chart shows the first infections and the first deaths.',
  'Healthy agents flee the center while the day counter keeps climbing.',
  'Each row of the table is a person who was alive this morning.',
  'The camera moves closer to the district where it all began, hours before the first case.',
  'When night falls, the lights in the houses go out one after another.',
];

function buildScript(sentences, targetChars = 3000) {
  let out = '';
  let i = 0;
  while (true) {
    const next = (out ? ' ' : '') + sentences[i % sentences.length];
    if (out.length + next.length > targetChars) break;
    out += next;
    i++;
    if (i > 1000) break;
  }
  return out;
}

function hashAudio(audio) {
  return crypto.createHash('sha256').update(Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength)).digest('hex');
}

function stats(runs) {
  const sorted = [...runs].sort((a, b) => a - b);
  const median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return { median, min: sorted[0], max: sorted[sorted.length - 1] };
}

const { tts, vocab, loadMs, dtype } = await createKokoro({ dtype: 'fp32' });
console.log(`Loaded ${dtype} in ${loadMs.toFixed(0)} ms`);

const esShort = ES_SENTENCES[0];
const enShort = EN_SENTENCES[0];

// Warm up kernels / allocations.
await synthesizeText(tts, vocab, esShort, { voice: 'ef_dora', lang: 'es' });

const report = {
  dtype,
  loadMs: +loadMs.toFixed(1),
  short: {},
  scripts: {},
  dtypeComparison: {},
};

for (const [lang, voice, text] of [['es', 'ef_dora', esShort], ['en', 'af_heart', enShort]]) {
  const runs = [];
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    const result = await synthesizeText(tts, vocab, text, { voice, lang });
    const wallMs = performance.now() - t0;
    runs.push({
      wallMs: +wallMs.toFixed(1),
      modelMs: +result.metrics.modelMs.toFixed(1),
      audioSec: result.audioDuration,
      rtf: +(result.audioDuration / (wallMs / 1000)).toFixed(2),
      chunks: result.metrics.chunks,
      words: result.words.length,
      hash: hashAudio(result.audio),
    });
  }
  report.short[lang] = {
    text,
    chars: text.length,
    runs,
    wallMs: stats(runs.map((r) => r.wallMs)),
    rtf: stats(runs.map((r) => r.rtf)),
    audioSec: runs[0].audioSec,
  };
  console.log(`short ${lang}:`, JSON.stringify(report.short[lang].wallMs), 'ms, audio', runs[0].audioSec, 's, RTF', JSON.stringify(report.short[lang].rtf));
}

for (const [lang, voice, sentences] of [['es', 'ef_dora', ES_SENTENCES], ['en', 'af_heart', EN_SENTENCES]]) {
  const script = buildScript(sentences, 3000);
  const runs = [];
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    const result = await synthesizeText(tts, vocab, script, { voice, lang, maxChars: 320 });
    const wallMs = performance.now() - t0;
    runs.push({
      wallMs: +wallMs.toFixed(1),
      modelMs: +result.metrics.modelMs.toFixed(1),
      audioSec: +result.audioDuration.toFixed(3),
      rtf: +(result.audioDuration / (wallMs / 1000)).toFixed(2),
      charsPerSec: +(script.length / (wallMs / 1000)).toFixed(1),
      chunks: result.metrics.chunks,
      words: result.words.length,
      monotonic: result.metrics.monotonic,
      lastWordBeforeAudioEnd: result.metrics.lastWordBeforeAudioEnd,
      discrepancySamples: result.metrics.discrepancySamples,
      hash: hashAudio(result.audio),
    });
  }
  const wallStats = stats(runs.map((r) => r.wallMs));
  const rtfStats = stats(runs.map((r) => r.rtf));
  const chars = script.length;
  const audioSec = runs[0].audioSec;
  const scale = 25000 / chars;
  report.scripts[lang] = {
    voice,
    chars,
    runs,
    deterministic: new Set(runs.map((r) => r.hash)).size === 1,
    wallMs: wallStats,
    rtf: rtfStats,
    audioSec,
    charsPerSec: +(chars / (wallStats.median / 1000)).toFixed(1),
    realtimeFactor: rtfStats.median,
    extrapolation25000: {
      wallSeconds: +(wallStats.median / 1000 * scale).toFixed(1),
      wallSecondsInclLoad: +(wallStats.median / 1000 * scale + loadMs / 1000).toFixed(1),
      audioSeconds: +(audioSec * scale).toFixed(1),
      audioMinutes: +(audioSec * scale / 60).toFixed(1),
    },
  };
  console.log(`script ${lang} (${chars} chars):`, JSON.stringify(runs.map((r) => ({ wallMs: r.wallMs, audioSec: r.audioSec, rtf: r.rtf, chunks: r.chunks }))));
  console.log(`  extrapolated 25000 chars:`, JSON.stringify(report.scripts[lang].extrapolation25000));
}

// Quick q8 vs fp32 comparison on the same short chunk.
{
  const es1 = ES_SENTENCES[0];
  const q8Model = await createKokoro({ dtype: 'q8' });
  await synthesizeText(q8Model.tts, q8Model.vocab, es1, { voice: 'ef_dora', lang: 'es' });
  const q8Runs = [];
  for (let i = 0; i < 2; i++) {
    const t0 = performance.now();
    const result = await synthesizeText(q8Model.tts, q8Model.vocab, es1, { voice: 'ef_dora', lang: 'es' });
    const wallMs = performance.now() - t0;
    q8Runs.push({ wallMs: +wallMs.toFixed(1), audioSec: result.audioDuration, rtf: +(result.audioDuration / (wallMs / 1000)).toFixed(2), words: result.words.map((w) => +w.start.toFixed(3)), hash: hashAudio(result.audio) });
  }
  const fp32Runs = report.short.es.runs.map((r) => ({ wallMs: r.wallMs, audioSec: r.audioSec, rtf: r.rtf, hash: r.hash }));
  report.dtypeComparison = {
    text: es1,
    q8: { loadMs: +q8Model.loadMs.toFixed(1), runs: q8Runs },
    fp32: { loadMs: +loadMs.toFixed(1), runs: fp32Runs },
  };
  console.log('q8 comparison:', JSON.stringify(q8Runs));
}

fs.writeFileSync(path.join(import.meta.dirname, 'bench.json'), JSON.stringify(report, null, 2));
console.log('Wrote bench.json');
