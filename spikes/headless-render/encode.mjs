// Encode 150 frames through path B into a real H.264 MP4 and validate it.
import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, stat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegPath from 'ffmpeg-static';
import { startServer } from './server.mjs';
import { launchBrowser, openScenePage, FPS, VIEWPORT } from './launch-config.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(ROOT, 'out');
const FRAMES = 150;
const OUT_MP4 = path.join(OUT_DIR, 'spike-150.mp4');

async function runFfmpeg(args) {
  try {
    const { stdout, stderr } = await execFileAsync(ffmpegPath, args, { maxBuffer: 10 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout || '', stderr: err.stderr || String(err) };
  }
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const { server, url } = await startServer(0);
  let browser;
  try {
    browser = await launchBrowser('gpu');
    const { page, context } = await openScenePage(browser, url);
    const info = await page.evaluate(() => window.rendererInfo);
    console.log('Renderer:', info.unmaskedRenderer);

    // Warm up shaders/capture path.
    for (let i = 0; i < 3; i++) await page.evaluate((n) => window.__captureFrameB(n), i);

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
        OUT_MP4,
      ],
      { stdio: ['pipe', 'ignore', 'pipe'] }
    );
    let ffErr = '';
    ff.stderr.on('data', (d) => { ffErr += d.toString(); });
    ff.stdin.on('error', () => {});
    const ffClosed = new Promise((resolve) => ff.on('close', (code, signal) => resolve({ code, signal })));

    const t0 = performance.now();
    for (let n = 0; n < FRAMES; n++) {
      const r = await page.evaluate((i) => window.__captureFrameB(i), n);
      const buf = Buffer.from(r.b64, 'base64');
      await new Promise((resolve, reject) => {
        if (ff.stdin.destroyed) return reject(new Error('ffmpeg stdin closed'));
        ff.stdin.write(buf, (err) => (err ? reject(err) : resolve()));
      });
    }
    ff.stdin.end();
    const ffExit = await ffClosed;
    const wallMs = performance.now() - t0;
    await writeFile(path.join(OUT_DIR, 'encode-ffmpeg.log'), ffErr);

    const mp4Stat = await stat(OUT_MP4);
    const mp4Bytes = await readFile(OUT_MP4);
    const moovOffset = mp4Bytes.indexOf(Buffer.from('moov'));
    const mdatOffset = mp4Bytes.indexOf(Buffer.from('mdat'));

    // 1) ffmpeg -i output (metadata).
    const probe = await runFfmpeg(['-i', OUT_MP4]);
    const durationMatch = probe.stderr.match(/Duration:\s*([0-9:.]+)/);
    const streamMatch = probe.stderr.match(/Stream #0:0[^\n]*/);

    // 2) Decode to null and count decoded frames.
    const countRun = await runFfmpeg([
      '-hide_banner', '-i', OUT_MP4, '-map', '0:v:0', '-f', 'null', '-',
    ]);
    const frameMatches = [...countRun.stderr.matchAll(/frame=\s*(\d+)/g)];
    const frameCount = frameMatches.length ? Number(frameMatches[frameMatches.length - 1][1]) : null;

    // 3) Full decode to null for corruption check.
    const decodeRun = await runFfmpeg(['-v', 'error', '-i', OUT_MP4, '-f', 'null', '-']);

    const durationSec = durationMatch ? (() => {
      const parts = durationMatch[1].split(':').map(Number);
      return parts[0] * 3600 + parts[1] * 60 + parts[2];
    })() : null;

    const report = {
      framesRequested: FRAMES,
      fps: FPS,
      renderer: info.unmaskedRenderer,
      wallMs: +wallMs.toFixed(2),
      msPerFrame: +(wallMs / FRAMES).toFixed(2),
      ffmpegExit: ffExit,
      mp4Bytes: mp4Stat.size,
      mp4Path: OUT_MP4,
      faststart: {
        moovOffset,
        mdatOffset,
        moovBeforeMdat: moovOffset >= 0 && mdatOffset >= 0 && moovOffset < mdatOffset,
      },
      ffmpegProbe: {
        exitCode: probe.code,
        duration: durationMatch ? durationMatch[1] : null,
        durationSec,
        expectedDurationSec: FRAMES / FPS,
        videoStreamLine: streamMatch ? streamMatch[0].trim() : null,
      },
      frameCount,
      framesExpected: FRAMES,
      frameCountOk: frameCount === FRAMES,
      decodeErrors: decodeRun.stderr.trim(),
      decodeExit: decodeRun.code,
    };
    await writeFile(path.join(OUT_DIR, 'encode-report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    await context.close();
  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error('FATAL', err);
  process.exit(1);
});
