import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GuionBlock } from '../script/guion.ts';
import { CARD_SECONDS, type PlannedBlock } from '../script/plan.ts';
import { ticksPerDay, type SimParams } from '../sim/params.ts';
import { speak, type Voice } from '../tts/kokoro.ts';

export interface TimelineWord {
  text: string;
  start: number;
  end: number;
}

export interface TimelineBlock {
  index: number;
  scene: string;
  props: Record<string, string | number>;
  filmStart: number;
  filmEnd: number;
  simStartTick: number;
  simEndTick: number;
  startDay: number;
  endDay: number;
  narration: string;
  narrationStart: number;
  narrationDuration: number;
  /** Tiempos absolutos de película. */
  words: TimelineWord[];
  audioKey: string | null;
}

export interface Timeline {
  fps: number;
  width: number;
  height: number;
  duration: number;
  voice: Voice;
  blocks: TimelineBlock[];
  sim: { agents: number; snapshotCount: number; everyTicks: number; days: number; ticksPerDay: number };
}

/** Aire antes y después de la locución dentro de un plano. */
const LEAD_IN = 0.35;
const TAIL = 0.45;

export interface BuildTimelineOptions {
  params: SimParams;
  plan: PlannedBlock[];
  guion: GuionBlock[];
  cacheDir: string;
  voice: Voice;
  speed?: number;
  snapshotCount: number;
  fps?: number;
  width?: number;
  height?: number;
}

/**
 * Sintetiza cada bloque narrado y monta la timeline: duraciones reales, tiempos de palabra
 * y el mapeo de tiempo de película a tiempo de simulación.
 */
export async function buildTimeline(options: BuildTimelineOptions): Promise<Timeline> {
  const perDay = ticksPerDay(options.params);
  const blocks: TimelineBlock[] = [];
  let cursor = 0;

  for (const planned of options.plan) {
    const content = options.guion[planned.index];
    if (!content) throw new Error(`El guion no tiene bloque para el índice ${planned.index}`);

    let narrationDuration = 0;
    let narrationStart = cursor;
    let words: TimelineWord[] = [];
    let audioKey: string | null = null;
    let blockSeconds: number = CARD_SECONDS.title_card;

    if (planned.scene === 'town_overview') {
      const speech = await speak(content.narration, {
        voice: options.voice,
        speed: options.speed,
        cacheDir: options.cacheDir,
      });
      narrationDuration = speech.duration;
      narrationStart = cursor + LEAD_IN;
      words = speech.words.map((word) => ({
        text: word.text,
        start: narrationStart + word.start,
        end: narrationStart + word.end,
      }));
      audioKey = speech.key;
      blockSeconds = LEAD_IN + speech.duration + TAIL;
      console.log(
        `  bloque ${planned.index} días ${planned.startDay}-${planned.endDay}: ${speech.duration.toFixed(1)} s de voz (${speech.cached ? 'cacheada' : 'sintetizada'})`,
      );
    } else {
      blockSeconds = CARD_SECONDS[planned.scene];
    }

    const filmStart = cursor;
    const filmEnd = cursor + blockSeconds;
    blocks.push({
      index: planned.index,
      scene: planned.scene,
      props: content.props,
      filmStart,
      filmEnd,
      simStartTick: planned.startTick,
      simEndTick: planned.endTick,
      startDay: planned.startDay,
      endDay: planned.endDay,
      narration: content.narration,
      narrationStart,
      narrationDuration,
      words,
      audioKey,
    });
    cursor = filmEnd;
  }

  return {
    fps: options.fps ?? 30,
    width: options.width ?? 1920,
    height: options.height ?? 1080,
    duration: cursor,
    voice: options.voice,
    blocks,
    sim: {
      agents: options.params.agents,
      snapshotCount: options.snapshotCount,
      everyTicks: options.params.snapshotEveryTicks,
      days: options.params.days,
      ticksPerDay: perDay,
    },
  };
}

export function writeTimeline(dir: string, timeline: Timeline, name = 'timeline.es.json'): string {
  const file = join(dir, name);
  writeFileSync(file, `${JSON.stringify(timeline, null, 2)}\n`, 'utf8');
  return file;
}

/** Busca el bloque que contiene un instante de película. */
export function blockAt(timeline: Timeline, filmTime: number): TimelineBlock {
  for (const block of timeline.blocks) {
    if (filmTime >= block.filmStart && filmTime < block.filmEnd) return block;
  }
  return timeline.blocks[timeline.blocks.length - 1];
}

/** Tick de simulación que corresponde a un instante de película. */
export function filmToSimTick(timeline: Timeline, filmTime: number): number {
  const block = blockAt(timeline, filmTime);
  const span = block.filmEnd - block.filmStart;
  if (span <= 0) return block.simStartTick;
  const progress = Math.min(Math.max((filmTime - block.filmStart) / span, 0), 1);
  return block.simStartTick + (block.simEndTick - block.simStartTick) * progress;
}

/** Instante de película en que ocurre un tick de simulación (o -1 si cae en un hueco). */
export function simTickToFilm(timeline: Timeline, simTick: number): number {
  for (const block of timeline.blocks) {
    if (simTick >= block.simStartTick && simTick < block.simEndTick) {
      const span = block.simEndTick - block.simStartTick;
      if (span <= 0) return block.filmStart;
      const progress = (simTick - block.simStartTick) / span;
      return block.filmStart + progress * (block.filmEnd - block.filmStart);
    }
  }
  return -1;
}
