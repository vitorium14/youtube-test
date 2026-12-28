import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream, existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { chromium } from 'playwright';

const require = createRequire(import.meta.url);
const FFMPEG = require('ffmpeg-static') as string;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.wav': 'audio/wav',
};

/**
 * Flags del spike de la Fase 0. En Chrome 159 la GPU real sale también sin ellos, pero el
 * default no es contrato; los de color y fuente sí hacen falta para que el texto sea
 * reproducible y para que el color no se vaya a otro espacio.
 */
const GPU_ARGS = [
  '--use-angle=d3d11',
  '--ignore-gpu-blocklist',
  '--enable-gpu',
  '--disable-gpu-sandbox',
  '--force-color-profile=srgb',
  '--force-device-scale-factor=1',
  '--disable-lcd-text',
  '--font-render-hinting=none',
];

interface Server {
  port: number;
  close: () => Promise<void>;
}

async function startServer(rootDir: string, harnessDir: string, videoDir: string): Promise<Server> {
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      let file: string;
      if (url.pathname.startsWith('/h/')) file = join(harnessDir, url.pathname.slice(3));
      else if (url.pathname.startsWith('/video/')) file = join(videoDir, url.pathname.slice(7));
      else if (url.pathname.startsWith('/node_modules/')) file = join(rootDir, url.pathname.slice(1));
      else {
        response.writeHead(404);
        response.end();
        return;
      }
      file = normalize(file);
      if (!existsSync(file)) {
        response.writeHead(404);
        response.end(`no existe ${url.pathname}`);
        return;
      }
      const info = await stat(file);
      response.writeHead(200, {
        'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
        'Content-Length': info.size,
      });
      createReadStream(file).pipe(response);
    } catch (error) {
      response.writeHead(500);
      response.end(String(error));
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

export interface RenderOptions {
  rootDir: string;
  harnessDir: string;
  videoDir: string;
  outputFile: string;
  fps: number;
  frameCount: number;
  from?: number;
  to?: number;
}

/**
 * Renderiza frame a frame por el camino B del spike: `canvas.toBlob('image/png')` en la
 * página, base64 por CDP y PNG directo al stdin de ffmpeg. Nada toca el disco.
 */
export async function renderVideo(options: RenderOptions): Promise<void> {
  const from = options.from ?? 0;
  const to = options.to ?? options.frameCount;
  const total = to - from;

  const server = await startServer(options.rootDir, options.harnessDir, options.videoDir);
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: GPU_ARGS });

  try {
    const context = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(300000);
    page.on('pageerror', (error) => console.error('[página]', error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') console.error('[consola]', message.text());
    });

    await page.goto(`http://127.0.0.1:${server.port}/h/index.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => (globalThis as unknown as { __ready?: boolean }).__ready === true, null, { timeout: 300000 });

    const ffmpeg = spawn(
      FFMPEG,
      [
        '-y',
        '-f', 'image2pipe',
        '-framerate', String(options.fps),
        '-c:v', 'png',
        '-i', '-',
        '-c:v', 'libx264',
        '-preset', 'slow',
        '-crf', '16',
        '-pix_fmt', 'yuv420p',
        '-colorspace', 'bt709',
        '-color_primaries', 'bt709',
        '-color_trc', 'bt709',
        '-movflags', '+faststart',
        '-r', String(options.fps),
        options.outputFile,
      ],
      { stdio: ['pipe', 'ignore', 'inherit'] },
    );

    const started = performance.now();
    for (let frame = from; frame < to; frame++) {
      const base64 = (await page.evaluate((n) =>
        (globalThis as unknown as { __frame: (n: number) => Promise<string> }).__frame(n),
      frame)) as string;
      const buffer = Buffer.from(base64, 'base64');
      if (!ffmpeg.stdin.write(buffer)) await once(ffmpeg.stdin, 'drain');
      const done = frame - from + 1;
      if (done % 300 === 0 || done === total) {
        const elapsed = (performance.now() - started) / 1000;
        const rate = done / elapsed;
        const remaining = (total - done) / Math.max(rate, 0.001);
        console.log(
          `  ${done}/${total} frames (${rate.toFixed(1)} fps, faltan ~${Math.round(remaining)} s)`,
        );
      }
    }

    ffmpeg.stdin.end();
    const [code] = (await once(ffmpeg, 'close')) as [number];
    if (code !== 0) throw new Error(`ffmpeg terminó con código ${code}`);
  } finally {
    await browser.close();
    await server.close();
  }
}

/** Muxa la pista de audio con el vídeo mudo y normaliza a -14 LUFS (estándar de YouTube). */
export async function muxAudio(videoFile: string, audioFile: string, outputFile: string): Promise<void> {
  const ffmpeg = spawn(
    FFMPEG,
    [
      '-y',
      '-i', videoFile,
      '-i', audioFile,
      '-c:v', 'copy',
      '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11',
      '-c:a', 'aac',
      '-b:a', '256k',
      '-ar', '48000',
      '-shortest',
      '-movflags', '+faststart',
      outputFile,
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const [code] = (await once(ffmpeg, 'close')) as [number];
  if (code !== 0) throw new Error(`ffmpeg (mux) terminó con código ${code}`);
}
