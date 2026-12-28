// Parallel scaling: 1, 2 and 4 Chrome workers rendering disjoint frame ranges.
// Measures aggregate frames/second in capture-only mode and with per-worker ffmpeg.
import { fork } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(ROOT, 'out');
const WORKER = path.join(ROOT, 'worker.mjs');

function runPool({ workerCount, mode, url, framesPerWorker }) {
  return new Promise((resolve, reject) => {
    const children = [];
    const results = [];
    let readyCount = 0;
    let doneCount = 0;
    let failed = false;
    let settled = false;
    let t0 = 0;

    const fail = (err) => {
      if (failed) return;
      failed = true;
      for (const c of children) { try { c.kill(); } catch {} }
      reject(err);
    };

    const timeout = setTimeout(() => fail(new Error(`pool timeout (${workerCount}w ${mode})`)), 300000);

    for (let w = 0; w < workerCount; w++) {
      const start = w * framesPerWorker;
      const child = fork(WORKER, [], {
        env: {
          ...process.env,
          SPIKE_URL: url,
          SPIKE_START: String(start),
          SPIKE_COUNT: String(framesPerWorker),
          SPIKE_MODE: mode,
        },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      });
      children.push(child);
      child.on('message', (msg) => {
        if (msg.type === 'ready') {
          readyCount++;
          if (readyCount === workerCount) {
            t0 = performance.now();
            for (const c of children) c.send({ type: 'go' });
          }
        } else if (msg.type === 'done') {
          results.push(msg);
          doneCount++;
          if (doneCount === workerCount) {
            const wallMs = performance.now() - t0;
            clearTimeout(timeout);
            settled = true;
            for (const c of children) {
              if (c.connected) c.disconnect();
              if (!c.killed) c.kill();
            }
            const totalFrames = workerCount * framesPerWorker;
            resolve({
              workerCount,
              mode,
              framesPerWorker,
              totalFrames,
              wallMs: +wallMs.toFixed(2),
              aggregateFps: +(totalFrames / (wallMs / 1000)).toFixed(2),
              aggregateMsPerFrame: +(wallMs / totalFrames).toFixed(2),
              workers: results.sort((a, b) => a.start - b.start),
              allFfmpegOk: mode !== 'encode' || results.every((r) => r.ffmpegExit && r.ffmpegExit.code === 0),
            });
          }
        } else if (msg.type === 'error') {
          fail(new Error(`worker error: ${msg.error}`));
        }
      });
      child.on('exit', (code) => {
        if (code !== 0 && !failed && !settled) fail(new Error(`worker exited with code ${code}`));
      });
      child.on('error', fail);
    }
  });
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const { server, url } = await startServer(0);
  const report = { results: [] };
  try {
    const plans = [
      { mode: 'capture', framesPerWorker: 90, counts: [1, 2, 4] },
      { mode: 'encode', framesPerWorker: 45, counts: [1, 2, 4] },
    ];
    for (const plan of plans) {
      for (const workerCount of plan.counts) {
        const r = await runPool({
          workerCount,
          mode: plan.mode,
          url,
          framesPerWorker: plan.framesPerWorker,
        });
        report.results.push(r);
        console.log(`${plan.mode} ${workerCount}w: ${r.aggregateFps} fps aggregate (${r.aggregateMsPerFrame} ms/frame, ${r.totalFrames} frames in ${r.wallMs} ms)`);
      }
    }
  } finally {
    server.close();
  }
  await writeFile(path.join(OUT_DIR, 'parallel.json'), JSON.stringify(report, null, 2));
  process.exit(0);
}

main().catch((err) => {
  console.error('FATAL', err);
  process.exit(1);
});
