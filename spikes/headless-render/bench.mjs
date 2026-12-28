// Main benchmark: GPU flags vs default launch, paths A/B/baseline, determinism.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegPath from 'ffmpeg-static';
import { startServer } from './server.mjs';
import {
  launchOptionsFor,
  openScenePage,
  VIEWPORT,
  FPS,
} from './launch-config.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(ROOT, 'out');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function pngSize(buf) {
  const sig = buf.subarray(0, 8).toString('hex');
  if (sig !== '89504e470d0a1a0a') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = values.reduce((a, b) => a + b, 0);
  const mean = sum / values.length;
  const median = sorted[Math.floor(sorted.length / 2)];
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  return {
    n: values.length,
    mean: +mean.toFixed(2),
    median: +median.toFixed(2),
    p95: +p95.toFixed(2),
    min: +sorted[0].toFixed(2),
    max: +sorted[sorted.length - 1].toFixed(2),
  };
}

async function runGpuMode({ url, mode, baselineN, pathAN, pathBN, determinism }) {
  const launchOptions = launchOptionsFor(mode);
  const browser = await chromium.launch(launchOptions);
  const result = {
    mode,
    browserVersion: browser.version(),
    launchArgs: launchOptions.args,
    headless: launchOptions.headless,
    channel: launchOptions.channel,
  };
  try {
    const { page, context, consoleErrors } = await openScenePage(browser, url);
    result.rendererInfo = await page.evaluate(() => window.rendererInfo);
    result.sceneInfo = await page.evaluate(() => window.__sceneInfo());
    result.consoleErrors = consoleErrors;

    // --- Determinism ---
    if (determinism) {
      const det = {};
      const captureHash = async (n) => {
        const r = await page.evaluate((i) => window.__captureFrameB(i), n);
        const buf = Buffer.from(r.b64, 'base64');
        return { sha: sha256(buf), bytes: buf.length };
      };
      const pixelHash = (n) => page.evaluate((i) => window.__pixelSha256(i), n);

      // Same frame twice in a row.
      const f0a = await captureHash(0);
      const f0b = await captureHash(0);
      det.frame0Repeat = {
        a: f0a.sha, b: f0b.sha, pngBytes: f0a.bytes, equal: f0a.sha === f0b.sha,
        pixelA: await pixelHash(0), pixelB: await pixelHash(0),
      };
      det.frame0Repeat.pixelEqual = det.frame0Repeat.pixelA === det.frame0Repeat.pixelB;

      // Jump sequence 90, 0, 90.
      const f90a = await captureHash(90);
      const f0c = await captureHash(0);
      const f90b = await captureHash(90);
      det.jump = {
        frame90First: f90a.sha,
        frame90AfterJump: f90b.sha,
        frame0Before: f0a.sha,
        frame0After: f0c.sha,
        frame0Stable: f0a.sha === f0c.sha,
        frame90Stable: f90a.sha === f90b.sha,
        frame0VsFrame90Differ: f0a.sha !== f90a.sha,
        pixel90Stable: (await pixelHash(90)) === (await pixelHash(90)),
      };

      // Path A screenshot determinism + sanity that it changes between frames.
      const shot = async (n) => {
        await page.evaluate((i) => window.__renderFrame(i), n);
        return page.screenshot({ type: 'png', clip: { x: 0, y: 0, ...VIEWPORT } });
      };
      const s0a = await shot(0);
      const s0b = await shot(0);
      const s90 = await shot(90);
      det.screenshot = {
        size: pngSize(s0a),
        frame0RepeatEqual: sha256(s0a) === sha256(s0b),
        frame0VsFrame90Differ: sha256(s0a) !== sha256(s90),
        frame0Sha: sha256(s0a),
      };
      result.determinism = det;
      await writeFile(path.join(OUT_DIR, `frame-a-${mode}.png`), s0a);
    }

    // --- Baseline: render + readPixels ---
    const warmup = Math.min(5, baselineN);
    for (let i = 0; i < warmup; i++) await page.evaluate((n) => window.__baselineFrame(n), i);
    const baseWalls = [];
    const baseRender = [];
    const baseRead = [];
    for (let i = 0; i < baselineN; i++) {
      const t0 = performance.now();
      const r = await page.evaluate((n) => window.__baselineFrame(n), 1000 + i);
      baseWalls.push(performance.now() - t0);
      baseRender.push(r.renderMs);
      baseRead.push(r.readMs);
    }
    result.baseline = {
      wallMsPerFrame: stats(baseWalls),
      inPageRenderMs: stats(baseRender),
      inPageReadPixelsMs: stats(baseRead),
    };

    // --- Path A: page.screenshot({ type: 'png', clip }) ---
    if (pathAN > 0) {
      for (let i = 0; i < Math.min(3, pathAN); i++) {
        await page.evaluate((n) => window.__renderFrame(n), i);
        await page.screenshot({ type: 'png', clip: { x: 0, y: 0, ...VIEWPORT } });
      }
      const walls = [];
      const sizes = [];
      let lastShot = null;
      for (let i = 0; i < pathAN; i++) {
        const n = 2000 + i;
        const t0 = performance.now();
        await page.evaluate((idx) => window.__renderFrame(idx), n);
        const buf = await page.screenshot({ type: 'png', clip: { x: 0, y: 0, ...VIEWPORT } });
        walls.push(performance.now() - t0);
        sizes.push(buf.length);
        lastShot = buf;
      }
      result.pathA = {
        msPerFrame: stats(walls),
        fps: +(1000 / (walls.reduce((a, b) => a + b, 0) / walls.length)).toFixed(2),
        pngBytesAvg: Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length),
        pngSize: pngSize(lastShot),
      };
      await writeFile(path.join(OUT_DIR, `pathA-${mode}.png`), lastShot);
    }

    // --- Path B: in-page toBlob -> base64 -> Node -> ffmpeg stdin ---
    if (pathBN > 0) {
      const tmpMp4 = path.join(OUT_DIR, `bench-b-${mode}.mp4`);
      for (let i = 0; i < Math.min(3, pathBN); i++) {
        await page.evaluate((n) => window.__captureFrameB(n), i);
      }
      const ff = spawn(
        ffmpegPath,
        [
          '-y',
          '-f', 'image2pipe',
          '-c:v', 'png',
          '-framerate', String(FPS),
          '-i', '-',
          '-c:v', 'libx264',
          '-pix_fmt', 'yuv420p',
          '-crf', '16',
          '-movflags', '+faststart',
          tmpMp4,
        ],
        { stdio: ['pipe', 'ignore', 'pipe'] }
      );
      let ffErr = '';
      ff.stderr.on('data', (d) => { ffErr += d.toString(); });
      let ffExit = null;
      const ffClosed = new Promise((resolve) => {
        ff.on('close', (code, signal) => { ffExit = { code, signal }; resolve(); });
      });
      ff.stdin.on('error', () => {});

      const walls = [];
      const renderMs = [];
      const blobMs = [];
      const b64Ms = [];
      const bytes = [];
      const tStart = performance.now();
      for (let i = 0; i < pathBN; i++) {
        const t0 = performance.now();
        const r = await page.evaluate((n) => window.__captureFrameB(n), 3000 + i);
        const buf = Buffer.from(r.b64, 'base64');
        bytes.push(buf.length);
        renderMs.push(r.renderMs);
        blobMs.push(r.blobMs);
        b64Ms.push(r.b64Ms);
        await new Promise((resolve, reject) => {
          if (ff.stdin.destroyed) return reject(new Error('ffmpeg stdin closed'));
          const ok = ff.stdin.write(buf, (err) => {
            if (err) reject(err);
            else resolve();
          });
          // node write callback fires once flushed to the pipe
          void ok;
        });
        walls.push(performance.now() - t0);
      }
      ff.stdin.end();
      await ffClosed;
      const wallTotal = performance.now() - tStart;
      result.pathB = {
        frames: pathBN,
        wallTotalMs: +wallTotal.toFixed(2),
        msPerFrameTotal: +(wallTotal / pathBN).toFixed(2),
        fps: +(1000 / (wallTotal / pathBN)).toFixed(2),
        perFrameWallMs: stats(walls),
        inPageRenderMs: stats(renderMs),
        inPageToBlobMs: stats(blobMs),
        inPageBase64Ms: stats(b64Ms),
        pngBytesAvg: Math.round(bytes.reduce((a, b) => a + b, 0) / bytes.length),
        ffmpegExit: ffExit,
        ffmpegStderrTail: ffErr.trim().split(/\r?\n/).slice(-4),
      };
      await writeFile(path.join(OUT_DIR, `bench-b-${mode}.ffmpeg.log`), ffErr);
    }
    await context.close();
  } finally {
    await browser.close();
  }
  return result;
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const args = process.argv.slice(2);
  const arg = (name, fallback) => {
    const hit = args.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.split('=')[1] : fallback;
  };
  const only = arg('mode', 'all');
  const shouldRun = (name) => only === 'all' || only === 'both' || only === name;

  const { server, url } = await startServer(0);
  const results = {
    meta: {
      node: process.version,
      platform: `${os.platform()} ${os.release()} ${os.arch()}`,
      cpus: os.cpus().length,
      cpuModel: os.cpus()[0]?.model,
      totalMemGB: +(os.totalmem() / 2 ** 30).toFixed(2),
      ffmpeg: ffmpegPath,
      viewport: VIEWPORT,
      fps: FPS,
      startedAt: new Date().toISOString(),
    },
  };
  try {
    if (shouldRun('gpu')) {
      results.gpu = await runGpuMode({
        url, mode: 'gpu', baselineN: 60, pathAN: 30, pathBN: 30, determinism: true,
      });
      console.log('GPU mode done');
    }
    if (shouldRun('default')) {
      results.default = await runGpuMode({
        url, mode: 'default', baselineN: 10, pathAN: 6, pathBN: 6, determinism: false,
      });
      console.log('Default mode done');
    }
    if (shouldRun('software')) {
      results.software = await runGpuMode({
        url, mode: 'software', baselineN: 5, pathAN: 3, pathBN: 3, determinism: false,
      });
      console.log('Software mode done');
    }
  } finally {
    server.close();
  }
  results.meta.finishedAt = new Date().toISOString();
  await writeFile(path.join(OUT_DIR, 'bench.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
}

main().catch((err) => {
  console.error('FATAL', err);
  process.exit(1);
});
