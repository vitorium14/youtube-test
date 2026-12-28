// One parallel render worker: launches its own Chrome, renders a frame range
// through path B, and either discards the PNGs (capture mode) or pipes them
// into its own ffmpeg process (encode mode). Parent coordinates via IPC.
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import ffmpegPath from 'ffmpeg-static';
import { launchBrowser, openScenePage, FPS } from './launch-config.mjs';

const url = process.env.SPIKE_URL;
const start = Number(process.env.SPIKE_START);
const count = Number(process.env.SPIKE_COUNT);
const mode = process.env.SPIKE_MODE || 'capture';

function send(msg) {
  if (process.send) process.send(msg);
}

function waitForGo() {
  return new Promise((resolve) => {
    process.on('message', (msg) => {
      if (msg && msg.type === 'go') resolve();
    });
  });
}

async function main() {
  let browser = await launchBrowser('gpu');
  let context;
  try {
    const opened = await openScenePage(browser, url);
    context = opened.context;
    const page = opened.page;

    // Warm up shaders, PNG encode path and pipe before the timed range.
    for (let i = 0; i < 3; i++) {
      await page.evaluate((n) => window.__captureFrameB(n), start + i);
    }

    send({ type: 'ready' });
    await waitForGo();

    let ff = null;
    let ffClosed = null;
    let ffErr = '';
    if (mode === 'encode') {
      ff = spawn(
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
          '-preset', 'medium',
          '-f', 'null',
          '-',
        ],
        { stdio: ['pipe', 'ignore', 'pipe'] }
      );
      ff.stderr.on('data', (d) => { ffErr += d.toString(); });
      ff.stdin.on('error', () => {});
      ffClosed = new Promise((resolve) => ff.on('close', (code, signal) => resolve({ code, signal })));
    }

    const t0 = performance.now();
    let bytesTotal = 0;
    let renderMsSum = 0;
    let blobMsSum = 0;
    for (let i = 0; i < count; i++) {
      const n = start + i;
      const r = await page.evaluate((idx) => window.__captureFrameB(idx), n);
      renderMsSum += r.renderMs;
      blobMsSum += r.blobMs;
      const buf = Buffer.from(r.b64, 'base64');
      bytesTotal += buf.length;
      if (ff) {
        await new Promise((resolve, reject) => {
          if (ff.stdin.destroyed) return reject(new Error('ffmpeg stdin closed'));
          ff.stdin.write(buf, (err) => (err ? reject(err) : resolve()));
        });
      }
    }
    let ffExit = null;
    if (ff) {
      ff.stdin.end();
      ffExit = await ffClosed;
    }
    const elapsedMs = performance.now() - t0;

    const doneMsg = {
      type: 'done',
      mode,
      start,
      count,
      elapsedMs: +elapsedMs.toFixed(2),
      msPerFrame: +(elapsedMs / count).toFixed(2),
      fps: +(1000 / (elapsedMs / count)).toFixed(2),
      avgs: {
        renderMs: +(renderMsSum / count).toFixed(2),
        toBlobMs: +(blobMsSum / count).toFixed(2),
        pngBytes: Math.round(bytesTotal / count),
      },
      ffmpegExit: ffExit,
      ffmpegErrorTail: ff ? ffErr.trim().split(/\r?\n/).slice(-3) : [],
    };
    await context.close();
    context = null;
    await browser.close();
    browser = null;
    send(doneMsg);
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    send({ type: 'error', error: String((err && err.stack) || err) });
    process.exit(1);
  }
);
