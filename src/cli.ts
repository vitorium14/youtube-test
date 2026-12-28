import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mixAudio, writeWav } from './audio/mix.ts';
import { muxAudio, renderVideo } from './render/driver.ts';
import { readDeepSeekKey } from './script/deepseek.ts';
import { parseGuion, serializeGuion, validateGuion, type GuionBlock } from './script/guion.ts';
import { writeNarration } from './script/narration.ts';
import { buildEditPlan } from './script/plan.ts';
import { DEFAULT_PARAMS, resolveParams, ticksPerDay, type PartialSimParams } from './sim/params.ts';
import { runSimulation, type DayMetrics, type SimEvent, type SimResult } from './sim/run.ts';
import { openSnapshotWriter, writeTrace, type TraceMeta } from './sim/trace.ts';
import { buildTimeline, writeTimeline } from './timeline/build.ts';
import type { Voice } from './tts/kokoro.ts';

const HELP = `Uso: node src/cli.ts <comando> [opciones]

Comandos:
  doctor   Comprueba el entorno: node, chrome, ffmpeg, clave y saldo de DeepSeek
  sim      Simula el pueblo y escribe su trace
  video    Pipeline completo del vídeo: guion, voz, timeline, audio, render y mux

Opciones de video:
  --slug <nombre>      Carpeta dentro de videos/ (por defecto zombi-100-dias)
  --voz <voz>          Voz de Kokoro: ef_dora | em_alex | em_santa
  --speed <n>          Velocidad de la voz (por defecto 1)
  --guion-nuevo        Regenera guion.es.md con DeepSeek aunque ya exista
  --solo-audio         Se queda en el audio y no renderiza frames
  --desde <f> --hasta <f>  Renderiza sólo ese rango de frames (pruebas)

Opciones de sim:
  --video <dir>        Carpeta del vídeo (por defecto videos/zombi-100-dias)
  --seed <n>           Semilla (por defecto 7)
  --days <n>           Días simulados (por defecto 100)
  --agents <n>         Habitantes (por defecto 5000)
  --tick <minutos>     Tamaño del tick (por defecto 30; debe dividir 1440)
  --patient-zero <t>   Tick en que aparece el paciente cero
  --set k=v,k=v        Sobrescribe cualquier parámetro de la simulación (para tantear)
`;

const DEFAULT_VIDEO = 'videos/zombi-100-dias';

function parseFlags(args: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      throw new Error(`Argumento inesperado: "${arg}"`);
    }
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      const previous = flags.get(key);
      // --set se puede repetir: se acumulan los pares separados por coma.
      flags.set(key, previous === undefined ? next : `${previous},${next}`);
      i++;
    } else {
      flags.set(key, 'true');
    }
  }
  return flags;
}

/** Traduce --set k=v,k=v a parámetros validados. */
function applyOverrides(flags: Map<string, string>, partial: PartialSimParams): void {
  const raw = flags.get('set');
  if (!raw) return;
  const target = partial as Record<string, number | undefined>;
  for (const pair of raw.split(',')) {
    const eq = pair.indexOf('=');
    if (eq < 0) throw new Error(`--set esperaba k=v, recibí "${pair}"`);
    const key = pair.slice(0, eq).trim();
    const value = Number(pair.slice(eq + 1));
    if (!(key in DEFAULT_PARAMS)) {
      throw new Error(`--set: "${key}" no es un parámetro de la simulación`);
    }
    if (!Number.isFinite(value)) {
      throw new Error(`--set: "${pair}" no es un número`);
    }
    target[key] = value;
  }
}

function numeric(flags: Map<string, string>, key: string): number | undefined {
  const raw = flags.get(key);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`--${key} esperaba un número, recibí "${raw}"`);
  }
  return value;
}

function pad(value: number | string, width: number): string {
  return String(value).padStart(width, ' ');
}
function printSummary(result: SimResult, meta: TraceMeta, elapsedMs: number, traceDir: string): void {
  const { params, metrics, events } = result;
  const snapshotMegabytes = (meta.files['agents.bin'].bytes / 1024 / 1024).toFixed(1);

  console.log('');
  console.log(`Simulación terminada en ${(elapsedMs / 1000).toFixed(1)} s`);
  console.log(`  seed=${params.seed}  días=${params.days}  agentes=${params.agents}  tick=${params.tickMinutes} min`);
  console.log(`  ticks=${result.ticks}  snapshots=${result.snapshotCount} cada ${result.snapshotEveryTicks} ticks (${snapshotMegabytes} MB en agents.bin)`);
  console.log(`  eventos=${events.length}  hash=${meta.hash.slice(0, 16)}…`);
  console.log(`  trace en ${join(traceDir, 'meta.json')}`);

  const byType = new Map<string, number>();
  for (const event of events) {
    byType.set(event.type, (byType.get(event.type) ?? 0) + 1);
  }
  console.log('');
  console.log('Eventos por tipo');
  for (const [type, count] of [...byType.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${pad(count, 5)}  ${type}`);
  }

  console.log('');
  console.log('Curva de la epidemia (sanos / contagiados / zombis / muertos)');
  console.log(`  ${pad('día', 4)} ${pad('sanos', 7)} ${pad('contag.', 8)} ${pad('zombis', 7)} ${pad('muertos', 8)}`);
  const step = Math.max(1, Math.ceil(metrics.length / 20));
  for (let i = 0; i < metrics.length; i += step) {
    const day = metrics[i];
    console.log(
      `  ${pad(day.day, 4)} ${pad(day.healthy, 7)} ${pad(day.latent, 8)} ${pad(day.zombie, 7)} ${pad(day.dead, 8)}`,
    );
  }

  console.log('');
  console.log('Eventos más importantes');
  const top = [...events]
    .filter((event) => event.type !== 'day_summary')
    .sort((a, b) => b.importance - a.importance || a.tick - b.tick)
    .slice(0, 10);
  for (const event of top) {
    console.log(`  día ${pad(event.day, 3)}  ${event.importance.toFixed(2)}  ${event.type}  ${JSON.stringify(event.details)}`);
  }
  console.log('');
}

async function cmdSim(flags: Map<string, string>): Promise<void> {
  const video = flags.get('video') ?? DEFAULT_VIDEO;
  const traceDir = join(video, 'trace');

  const partial: PartialSimParams = {
    seed: numeric(flags, 'seed'),
    days: numeric(flags, 'days'),
    agents: numeric(flags, 'agents'),
    tickMinutes: numeric(flags, 'tick'),
    patientZeroTick: numeric(flags, 'patient-zero'),
  };
  applyOverrides(flags, partial);
  const params = resolveParams(partial);

  mkdirSync(traceDir, { recursive: true });
  const ticks = params.days * (1440 / params.tickMinutes);
  const snapshotCount = Math.ceil(ticks / params.snapshotEveryTicks);
  const writer = openSnapshotWriter(
    join(traceDir, 'agents.bin'),
    params.agents,
    snapshotCount,
    params.snapshotEveryTicks,
  );

  const started = performance.now();
  const result = runSimulation(params, (tick, x, y, state) => writer.push(tick, x, y, state));
  const elapsedMs = performance.now() - started;
  const snapshots = writer.finish();
  const meta = writeTrace(traceDir, result, snapshots);

  printSummary(result, meta, elapsedMs, traceDir);
  console.log(`Trace escrito en ${traceDir}`);
}

async function cmdDoctor(): Promise<void> {
  const ok = (label: string, detail: string): void => console.log(`  ok     ${label}: ${detail}`);
  const missing = (label: string, detail: string): void => console.log(`  falta  ${label}: ${detail}`);

  console.log('Entorno');
  ok('node', process.version);

  const chromePaths = [
    process.env.ProgramFiles ? join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe') : '',
    process.env['ProgramFiles(x86)'] ? join(process.env['ProgramFiles(x86)'], 'Google/Chrome/Application/chrome.exe') : '',
  ].filter(Boolean);
  const chrome = chromePaths.find((path) => existsSync(path));
  if (chrome) ok('chrome', chrome);
  else missing('chrome', 'no está en las rutas habituales');

  const ffmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  if (ffmpeg.status === 0) ok('ffmpeg', (ffmpeg.stdout.split('\n')[0] ?? '').trim());
  else missing('ffmpeg', 'no está en el PATH; irá como dependencia del proyecto');

  const key = readDeepSeekKey();
  if (!key) {
    missing('DEEPSEEK_API_KEY', 'no está en el entorno ni en ~/.ytstudio/env');
    return;
  }
  ok('DEEPSEEK_API_KEY', 'presente');

  try {
    const response = await fetch('https://api.deepseek.com/user/balance', {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!response.ok) {
      missing('saldo DeepSeek', `HTTP ${response.status}`);
      return;
    }
    const data = (await response.json()) as {
      balance_infos?: { currency: string; total_balance: string }[];
    };
    const info = data.balance_infos?.[0];
    ok('saldo DeepSeek', info ? `${info.total_balance} ${info.currency}` : 'la respuesta no trae saldo');
  } catch (error) {
    missing('saldo DeepSeek', error instanceof Error ? error.message : String(error));
  }
}

async function cmdVideo(flags: Map<string, string>): Promise<void> {
  const slug = flags.get('slug') ?? 'zombi-100-dias';
  const videoDir = join('videos', slug);
  const traceDir = join(videoDir, 'trace');
  const outDir = join(videoDir, 'out');
  const cacheDir = join(videoDir, 'cache', 'tts');
  mkdirSync(outDir, { recursive: true });

  const meta = JSON.parse(readFileSync(join(traceDir, 'meta.json'), 'utf8')) as TraceMeta;
  const params = resolveParams(meta.params);
  const events = JSON.parse(readFileSync(join(traceDir, 'events.json'), 'utf8')) as SimEvent[];
  const metrics = JSON.parse(readFileSync(join(traceDir, 'metrics.json'), 'utf8')) as DayMetrics[];

  const plan = buildEditPlan(params, events);
  const narrated = plan.filter((block) => block.scene === 'town_overview').length;
  console.log(`Plan de montaje: ${plan.length} bloques (${narrated} narrados)`);

  const ideaFile = join(videoDir, 'idea.md');
  const idea = existsSync(ideaFile)
    ? readFileSync(ideaFile, 'utf8').trim()
    : 'Un zombi en un pueblo de 5.000 habitantes y la simulación en marcha 100 días.';
  const voice = (flags.get('voz') ?? 'ef_dora') as Voice;
  const speed = numeric(flags, 'speed') ?? 1;
  const guionFile = join(videoDir, 'guion.es.md');

  if (!existsSync(guionFile) || flags.has('guion-nuevo')) {
    console.log('Generando la narración con DeepSeek...');
    const texts = await writeNarration({ idea, params, plan, events, metrics });
    const last = metrics[metrics.length - 1];
    const blocks: GuionBlock[] = plan.map((block): GuionBlock => {
      if (block.scene === 'title_card') {
        return { scene: 'title_card', props: { text: '100 DÍAS', sub: 'Un zombi en un pueblo de 5.000 habitantes' }, narration: '' };
      }
      if (block.scene === 'outro_card') {
        return {
          scene: 'outro_card',
          props: { text: 'DÍA 100', sub: `${last.healthy.toLocaleString('es-ES')} supervivientes` },
          narration: '',
        };
      }
      return {
        scene: 'town_overview',
        props: { days: `${block.startDay}-${block.endDay}` },
        narration: texts.get(block.index) ?? '',
      };
    });
    writeFileSync(guionFile, serializeGuion(blocks, `Guion — ${slug}`), 'utf8');
    console.log(`Guion escrito en ${guionFile}`);
  }

  const guion = parseGuion(readFileSync(guionFile, 'utf8'));
  const problems = validateGuion(guion, plan.length);
  if (problems.length > 0) throw new Error(`Guion inválido:\n- ${problems.join('\n- ')}`);

  console.log('Sintetizando la voz...');
  const timeline = await buildTimeline({
    params,
    plan,
    guion: guion.blocks,
    cacheDir,
    voice,
    speed,
    snapshotCount: meta.snapshotCount,
  });
  writeTimeline(videoDir, timeline);
  const frameCount = Math.round(timeline.duration * timeline.fps);
  console.log(`Timeline: ${timeline.duration.toFixed(1)} s, ${frameCount} frames`);

  console.log('Mezclando el audio...');
  const stereo = mixAudio({
    timeline,
    cacheDir,
    events,
    metrics,
    ticksPerDay: ticksPerDay(params),
    agents: params.agents,
  });
  const audioFile = join(outDir, 'audio.wav');
  writeWav(audioFile, stereo);
  console.log(`Audio: ${audioFile}`);

  if (flags.has('solo-audio')) return;

  const from = numeric(flags, 'desde');
  const to = numeric(flags, 'hasta');
  const silentFile = join(outDir, 'video.mp4');
  console.log(`Renderizando frames ${from ?? 0}..${to ?? frameCount}...`);
  await renderVideo({
    rootDir: process.cwd(),
    harnessDir: join('src', 'render', 'harness'),
    videoDir,
    outputFile: silentFile,
    fps: timeline.fps,
    frameCount,
    from,
    to,
  });

  if (from !== undefined || to !== undefined) {
    console.log('Render parcial: no se hace el mux final.');
    return;
  }

  const finalFile = join(outDir, `${slug}.mp4`);
  await muxAudio(silentFile, audioFile, finalFile);
  console.log(`Vídeo final: ${finalFile}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0] ?? 'help';
  const flags = parseFlags(args.slice(1));

  switch (command) {
    case 'sim':
      await cmdSim(flags);
      break;
    case 'doctor':
      await cmdDoctor();
      break;
    case 'video':
      await cmdVideo(flags);
      break;
    case 'help':
    case '--help':
      console.log(HELP);
      break;
    default:
      console.error(`Comando desconocido: ${command}\n`);
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `error: ${error.message}` : error);
  process.exitCode = 1;
});
